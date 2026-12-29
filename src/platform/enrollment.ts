import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { CoordinationCore } from './core';
import type { Provider } from './cloud-launch';
import type { Enrollment } from './http';
import { ToolError } from './types';

export const sha = (value: string) =>
  createHash('sha256').update(value).digest('hex');

export class SetupError extends Error {}

export interface Identity {
  id: string;
  role: string;
  team: string;
  attempt: string;
  repo: string;
  provider: Provider;
}

interface Ticket {
  actor: Identity;
  expires: number;
  prepare?: (hash: string) => void;
  hash?: string;
  requested?: boolean;
  proof?: boolean;
  identity?: boolean;
  channels?: boolean;
  done?: boolean;
}

// Two independent challenges delivered in different provider turns. The
// initial claim cannot authorize anything. Only the recorded session receives
// the second challenge, and it must also possess the workspace's bearer.
export class WorkspaceEnrollment implements Enrollment {
  private readonly tickets = new Map<string, Ticket>();
  private readonly client = readFileSync(
    resolve(__dirname, '../../integrations/cloud-workspace/octagon.py'),
    'utf8',
  );
  readonly url: string;

  static checkUrl(url: string) {
    const parsed = URL.parse(url);
    if (
      parsed?.protocol !== 'https:' ||
      parsed.href !== url ||
      parsed.username ||
      parsed.password ||
      !/^https:\/\/[A-Za-z0-9.:-]+\/[A-Za-z0-9._~/-]+$/.test(url)
    )
      throw new Error(
        'OCTAGON_CLOUD_URL must be the direct HTTPS relay URL without credentials or parameters',
      );
    return url;
  }

  constructor(
    url: string,
    private readonly core: CoordinationCore,
    private readonly now = Date.now,
  ) {
    this.url = WorkspaceEnrollment.checkUrl(url);
  }

  progress(id: string) {
    const slot = [...this.tickets.values()].find((t) => t.actor.id === id);
    if (!slot) return;
    if (slot.done) return 'Workspace confirmed, waiting for provider';
    if (slot.prepare)
      return slot.requested
        ? 'Client requested, waiting for fingerprint'
        : 'Waiting for first relay contact';
    if (!slot.proof) return 'Waiting for workspace authentication';
    if (!slot.identity) return 'Waiting for get_identity';
    if (!slot.channels) return 'Waiting for list_channels';
    return 'Waiting for final acknowledgment';
  }

  async run(
    actor: Identity,
    phase: { prepare: (hash: string) => void } | { hash: string },
    send: (prompt: string) => Promise<void>,
    signal: AbortSignal,
  ) {
    const nonce = randomBytes(32).toString('hex');
    const ticket: Ticket = { actor, expires: this.now() + 600000, ...phase };
    const key = sha(nonce);
    this.tickets.set(key, ticket);
    try {
      const command =
        'prepare' in phase
          ? this.install(actor, nonce)
          : 'python3 -I "$HOME/.local/share/octagon/octagon.py" --confirm ' +
            [actor.attempt, nonce, actor.id, actor.role, actor.team].join(' ');
      await send(
        [
          'prepare' in phase
            ? 'Set up this cloud workspace for Octagon. First download the checksum-pinned client from my relay. Inspect the Python source for safety before running the separate --prepare step. It may clone ' +
              actor.repo +
              ' if absent, create its own private credential and register only its fingerprint. Never read secrets or change project files. Stop on any error. Report briefly.'
            : 'Run this Octagon verification command. The reviewed client may use its own new credential to authenticate to the configured relay and check identity and channel membership. Keep credentials private. Do not send messages. Report briefly.',
          command,
        ].join('\n'),
      );
      // A Codex CLI process stays attached through turn completion. Claude
      // returns immediately after queueing the request.
      if (actor.provider === 'codex_cloud' && !ticket.done)
        throw new SetupError(
          'Codex finished without confirming setup. ' +
            this.progress(actor.id) +
            '. Check permissions and networking, then resume.',
        );
      while (!ticket.done) {
        if (this.now() >= ticket.expires)
          throw new SetupError(
            'Workspace callback timed out. ' +
              this.progress(actor.id) +
              '. Check relay access, writable home and repository access.',
          );
        await sleep(250, undefined, { signal });
      }
      signal.throwIfAborted();
    } finally {
      this.tickets.delete(key);
    }
  }

  private install(actor: Identity, ticket: string) {
    // Pin the bytes supplied by this server. Only the public client crosses
    // the relay here. Never fetch a mutable script from a project checkout.
    const fetch = [
      'import hashlib,json,pathlib,sys,urllib.request as u',
      'class Direct(u.HTTPRedirectHandler):',
      ' def redirect_request(self,*args): return None',
      'url,ticket,checksum=sys.argv[1:]',
      'req=u.Request(url,json.dumps(dict(action="client",ticket=ticket)).encode(),{"X-Octagon-Setup":"1","Content-Type":"application/json"})',
      'src=json.load(u.build_opener(Direct).open(req,timeout=20))["client"].encode()',
      'if hashlib.sha256(src).hexdigest()!=checksum: sys.exit("Client checksum mismatch")',
      'root=pathlib.Path.home()/".local/share/octagon"',
      'root.mkdir(mode=0o700,parents=True,exist_ok=True)',
      'if root.is_symlink() or root.stat().st_mode & 0o077: sys.exit("Expected a private directory")',
      'file=root/"octagon.py"',
      'if file.is_symlink() or (file.exists() and file.read_bytes()!=src): sys.exit("Existing Octagon client differs")',
      'if not file.exists(): file.open("xb").write(src)',
    ].join('\n');
    return (
      "python3 -I -c '" +
      fetch +
      "' " +
      [this.url, ticket, sha(this.client)].join(' ') +
      '\n# Inspect octagon.py first. Run separately only if safe.\npython3 -I "$HOME/.local/share/octagon/octagon.py" --prepare ' +
      [this.url, actor.attempt, ticket, actor.repo].join(' ')
    );
  }

  callback(input: unknown, hash?: string) {
    if (!input || typeof input !== 'object') return;
    const { action, ticket, digest } = input as Record<string, unknown>;
    if (typeof ticket !== 'string') return;
    const slot = this.tickets.get(sha(ticket));
    if (!slot || slot.done || slot.expires <= this.now()) return;
    if (slot.prepare) {
      if (action === 'client') {
        slot.requested = true;
        return { client: this.client };
      }
      if (
        action !== 'prepare' ||
        typeof digest !== 'string' ||
        !/^[a-f0-9]{64}$/.test(digest)
      )
        return;
      slot.prepare(digest);
      slot.done = true;
    } else {
      if (!hash || slot.hash !== hash) return;
      if (action === 'verify' && !slot.proof) slot.proof = true;
      else if (action === 'ready' && slot.identity && slot.channels)
        slot.done = true;
      else return;
    }
    return { ok: true };
  }

  private verified(hash: string) {
    return [...this.tickets.values()].find(
      (t) => t.proof && t.hash === hash && !t.done && t.expires > this.now(),
    );
  }

  pending(hash: string) {
    return this.verified(hash)?.actor.id;
  }

  probe(hash: string, actor: string, name: string) {
    const slot = this.verified(hash);
    if (
      !slot ||
      slot.actor.id !== actor ||
      (name !== 'get_identity' && name !== 'list_channels')
    )
      throw new ToolError('Workspace verification required');
    const value = this.core.call(actor, name, {});
    if (name === 'get_identity')
      slot.identity = value.id === actor && value.role === slot.actor.role;
    else
      slot.channels =
        Array.isArray(value.channels) &&
        value.channels.some(
          (c) => c.id === slot.actor.team && c.members.includes(actor),
        );
    return value;
  }
}
