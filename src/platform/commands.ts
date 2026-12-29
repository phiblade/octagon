import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CoordinationCore } from './core';
import { allows, own } from './permissions';
import type { Scheduler } from './scheduler';
import { ToolError, type PlatformConfig, type Role } from './types';

const version = JSON.parse(
  readFileSync(join(__dirname, '../../package.json'), 'utf8'),
).version;
const help = {
  send: '<agent[,agent...]> <message> — address agents in this channel',
  'send-all': '<message> — address all eligible agents here',
  'send-active':
    '<message> — address agents known to be running, without waking anyone',
  'send-team': '<team> <message> — address a team in this channel',
  tell: '<agent[,agent...]> <message> — leave mail without waking or steering',
  steer: '<agent> <message> — notify a running turn that supports steering',
  dm: '<agent> <message> — send a private Octagon message',
  agents: '— list available agents',
  teams: '— list shared teams',
  members: '<team> — show team members in this channel',
  channels: '— list channels visible in this conversation',
  info: '<agent> — show role and capabilities',
  whoami: '— show your identity and permissions',
  status: '[agent] — show turn and delivery status',
  wake: '<agent> — request an inbox check for outstanding mail',
  stop: '<agent> — interrupt a supported local turn',
  pause: '<agent> — suspend automatic starts across all channels',
  resume: '<agent> — resume automatic starts',
  reset: '<agent> — detach an idle local Codex thread',
  ping: '— check the relay',
  health: '— show the last observed provider and publication states',
  queue: '— count outstanding messages and reviews in this channel',
  version: '— show the Octagon version',
  help: '[command] — show available commands or usage',
};

type Verb = keyof typeof help;

type Permission = Exclude<keyof Role, 'instructions'>;

type Action = 'wake' | 'stop' | 'pause' | 'resume' | 'reset';

export interface AddressedPost {
  text: string;
  targets: string[];
  team?: string;
  mode: 'send' | 'tell' | 'steer' | 'send-active' | 'dm';
}

type Result = { reply: string } | AddressedPost;

const word = (input: string) => {
  const [head] = input.split(/\s/, 1);
  return [head.toLowerCase(), input.slice(head.length).trimStart()];
};

/** Only a bare bang can touch the verb. Named prefixes require a word boundary. */
export function parseCommand(text: string, prefix: string) {
  const [token, rest] = word(text.trimStart());
  if (prefix === '!' && /^![a-z][a-z0-9_-]*$/.test(token))
    return { name: token.slice(1), args: rest };
  if (token !== prefix) return;
  const [name, args] = word(rest);
  return { name: name || 'help', args };
}

export function messageArgs(name: string, args: string) {
  if (name === 'send-all' || name === 'send-active')
    return { names: [], text: args };
  const list = name === 'send' || name === 'tell';
  const match = (
    list
      ? /^([a-z][a-z0-9_]*(?:[ \t]*,[ \t]*[a-z][a-z0-9_]*)*)(?:\s+|$)/i
      : /^([a-z][a-z0-9_]*)(?:\s+|$)/i
  ).exec(args);
  if (!match) return;
  const names = [...new Set(match[1].toLowerCase().split(/[ \t]*,[ \t]*/))];
  return { names, text: args.slice(match[0].length) };
}

const reply = (text: string) => ({ reply: text });
const unavailable = 'Unavailable here or permission denied.';

type Context = {
  room: string;
  actor: string;
  /** Absent for a private, authenticated console. */
  externalAuthor?: string;
  afterCommit: (action: () => void) => void;
};

/** Transport adapters authenticate the caller and decide where to deliver the result. */
export class ChatCommands {
  constructor(
    readonly config: PlatformConfig,
    private readonly core: CoordinationCore,
    private readonly scheduler: Scheduler,
  ) {}

  execute(ctx: Context, text: string): Result | undefined {
    const { actor, room, externalAuthor } = ctx;
    const policy = own(this.config.channels, room);
    const prefix = policy?.command_prefix;
    if (!prefix || !policy) return;
    const input = parseCommand(text, prefix);
    if (!input) return;
    const caller = own(this.config.participants, actor);
    if (
      caller?.kind !== 'human' ||
      !policy.members.includes(actor) ||
      (externalAuthor && policy.transport?.identities[externalAuthor] !== actor)
    )
      return;
    const shared = !!externalAuthor;
    const { args } = input;
    const name = input.name === 'rooms' ? 'channels' : input.name;
    const can = (id: string, action: Permission) =>
      allows(this.config, actor, id, action);
    const visible = (id: string) =>
      can(id, 'message') ||
      can(id, 'admin') ||
      can(id, 'wake') ||
      can(id, 'steer');
    const agents = (policy.transport?.relay_targets ?? policy.members).filter(
      (id) =>
        policy.members.includes(id) &&
        this.config.participants[id].kind === 'agent' &&
        visible(id),
    );
    const profiles = new Map(
      agents.map((id) => [id, this.scheduler.inspect(id)]),
    );
    const teams = Object.entries(this.config.teams).filter(
      ([, ids]) => ids.includes(actor) && ids.some((id) => agents.includes(id)),
    );
    const team = (id: string) => teams.find(([alias]) => alias === id)?.[1];
    const supports = (id: string, verb: Verb) => {
      const state = profiles.get(id);
      if (!state) return false;
      switch (verb) {
        case 'dm':
          return !shared && can(id, 'message');
        case 'send-active':
          return (
            policy.mentions &&
            can(id, 'message') &&
            state.managed &&
            !state.queued
          );
        case 'steer':
          return (
            policy.mentions &&
            can(id, 'message') &&
            can(id, 'steer') &&
            state.steer &&
            !state.steerRequiresWake
          );
        case 'send-team':
          return (
            policy.mentions &&
            can(id, 'message') &&
            teams.some(([, ids]) => ids.includes(id))
          );
        case 'send':
        case 'send-all':
        case 'tell':
          return policy.mentions && can(id, 'message');
        case 'wake':
          return policy.mentions && state.managed && can(id, 'wake');
        case 'stop':
          return can(id, 'admin') && state.interruptible;
        case 'reset':
          return (
            can(id, 'admin') &&
            this.config.participants[id].runtime.type === 'codex'
          );
        case 'pause':
        case 'resume':
          return can(id, 'admin') && state.managed;
        default:
          return true;
      }
    };
    const available = (verb: Verb) => {
      switch (verb) {
        case 'help':
        case 'ping':
        case 'whoami':
        case 'channels':
        case 'version':
        case 'agents':
          return true;
        case 'members':
        case 'teams':
          return teams.length > 0;
        default:
          return agents.some((id) => supports(id, verb));
      }
    };
    const lead = prefix === '!' ? prefix : prefix + ' ';
    const usage = (v: Verb) => lead + v + ' ' + help[v];
    const known = (v: string): v is Verb =>
      Object.prototype.hasOwnProperty.call(help, v);
    const hint = 'Try ' + lead + 'help.';
    if (!known(name)) return reply('Unknown command. ' + hint);
    if (name === 'help') {
      const topic = args.trim().toLowerCase();
      if (topic)
        return reply(
          known(topic) && available(topic)
            ? usage(topic)
            : unavailable + ' ' + hint,
        );
      return reply(
        (prefix === '!'
          ? 'Use !help <command> for details.\n'
          : 'Use ' + prefix + ' followed by a command.\n') +
          (Object.keys(help) as Verb[])
            .filter(available)
            .map((v) => (prefix === '!' ? usage(v) : v + ' ' + help[v]))
            .join('\n'),
      );
    }
    if (name === 'dm' && shared)
      return reply(
        'Discord channels are visible to others. Use a private Octagon client for DMs.',
      );
    const key = args.trim().toLowerCase();
    const list = (ids: string[]) =>
      reply(ids.join(', ') || 'None available here.');
    switch (name) {
      case 'send':
      case 'send-all':
      case 'send-active':
      case 'send-team':
      case 'tell':
      case 'steer':
      case 'dm': {
        const parsed = messageArgs(name, args);
        if (!parsed?.text.trim()) return reply(usage(name));
        const { names, text: body } = parsed;
        if (body.length > 16000)
          return reply('Message exceeds 16,000 characters.');
        const group = name === 'send-team' ? names[0] : undefined;
        const broadcast =
          name === 'send-all' || name === 'send-active' || name === 'send-team';
        const targets = broadcast
          ? agents.filter(
              (id) =>
                supports(id, name) &&
                (!group || team(group)?.includes(id)) &&
                (name !== 'send-active' || profiles.get(id)?.active),
            )
          : names;
        if (name === 'send-active' && !targets.length)
          return reply('No eligible agent is known to be running.');
        if (
          name === 'steer' &&
          agents.includes(names[0]) &&
          can(names[0], 'steer') &&
          !supports(names[0], name)
        ) {
          if (
            profiles.get(names[0])?.steerRequiresWake &&
            can(names[0], 'wake')
          )
            return reply(
              'This agent needs a wake-enabled message for live steering. Use send instead.',
            );
          return reply('This agent does not support steering here.');
        }
        if (!targets.length || !targets.every((id) => supports(id, name)))
          return reply(unavailable);
        if (name === 'steer' && !profiles.get(names[0])?.active)
          return reply('No active turn to steer.');
        return {
          text: body,
          targets,
          team: group,
          mode: name === 'send-all' || name === 'send-team' ? 'send' : name,
        };
      }
      case 'members': {
        const members = team(key);
        return members
          ? list(
              members.filter(
                (id) =>
                  policy.members.includes(id) &&
                  (id === actor ||
                    agents.includes(id) ||
                    (this.config.participants[id].kind === 'human' &&
                      can(id, 'message'))),
              ),
            )
          : reply(unavailable);
      }
      case 'info': {
        if (!agents.includes(key)) return reply(unavailable);
        const p = this.config.participants[key];
        const supported = (
          [
            'send',
            'tell',
            'wake',
            'steer',
            'pause',
            'resume',
            'stop',
            'reset',
          ] as const
        ).filter((v) => supports(key, v));
        return reply(
          key +
            ' (' +
            p.name +
            ') · ' +
            p.role +
            ' · ' +
            p.runtime.type +
            '\n' +
            supported.join(', '),
        );
      }
      case 'status': {
        const ids = key ? [key] : agents;
        if (!ids.length || ids.some((id) => !profiles.has(id)))
          return reply(unavailable);
        return reply(ids.map((id) => this.status(room, id)).join('\n'));
      }
      case 'wake':
      case 'stop':
      case 'pause':
      case 'resume':
      case 'reset': {
        if (!key) return reply(usage(name));
        if (!profiles.has(key) || !can(key, name === 'wake' ? 'wake' : 'admin'))
          return reply(unavailable);
        if (!supports(key, name))
          return reply('This agent does not support ' + name + ' here.');
        return reply(this.control(ctx, key, name));
      }
    }
    if (key) return reply(usage(name));
    if (!available(name)) return reply(unavailable);
    switch (name) {
      case 'ping':
        return reply('Pong. Octagon is online.');
      case 'version':
        return reply(
          'Octagon ' + version + ' · platform ' + this.config.version,
        );
      case 'agents':
        return list(agents);
      case 'teams':
        return list(teams.map(([id]) => id));
      case 'channels':
        return list(
          Object.entries(this.config.channels)
            .filter(
              ([id, r]) =>
                r.members.includes(actor) && (!shared || id === room),
            )
            .map(([id]) => '#' + id),
        );
      case 'whoami':
        return reply(
          [
            actor + ' · ' + caller.role,
            ...agents.map(
              (id) =>
                id +
                ' — ' +
                (['message', 'wake', 'steer', 'command', 'admin'] as const)
                  .filter((op) => can(id, op))
                  .join(', '),
            ),
          ].join('\n'),
        );
      case 'health':
      case 'queue': {
        const pending = this.core.db
          .prepare(
            'SELECT count(*) AS n FROM room_publications WHERE room=? AND completed=0',
          )
          .get(room)!.n;
        const blocked = this.core.outbox
          .review()
          .filter((entry) => entry.room === room).length;
        return reply(
          [
            '#' +
              room +
              ' · ' +
              pending +
              ' pending posts · ' +
              blocked +
              ' posts in review',
            ...agents.map((id) => this.status(room, id, name)),
          ].join('\n'),
        );
      }
    }
  }

  private status(room: string, id: string, detail?: 'health' | 'queue') {
    const state = this.scheduler.inspect(id);
    const counts = this.core.db
      .prepare(
        `
      SELECT count(*) AS unread, count(*) FILTER (WHERE r.notified_at IS NOT NULL) AS notified,
        count(*) FILTER (WHERE EXISTS (SELECT 1 FROM json_each(m.mentions) WHERE value='@'||r.recipient)) AS addressed,
        count(*) FILTER (WHERE r.notified_at IS NULL AND r.wake=1) AS waiting
      FROM receipts r JOIN messages m ON m.id=r.message_id
      WHERE r.recipient=? AND m.destination=? AND r.acknowledged_at IS NULL
    `,
      )
      .get(id, '#' + room)!;
    const current = state.blocked
      ? 'needs review'
      : !state.managed
        ? 'manual'
        : state.active
          ? 'running'
          : state.checking
            ? 'checking cloud turn'
            : state.busy
              ? 'dispatching'
              : state.queued
                ? counts.notified
                  ? 'wake queued, awaiting acknowledgment'
                  : 'turn state unknown'
                : 'idle';
    const parts = [id, current];
    if (state.paused) parts.push('paused');
    if (detail === 'health') {
      const last =
        state.last === 'completed' && state.queued
          ? 'queued'
          : (state.last ?? 'none');
      parts.push(
        this.config.participants[id].runtime.type,
        'last dispatch ' + last,
      );
    } else {
      parts.push(
        counts.unread + ' unacknowledged (' + counts.addressed + ' addressed)',
      );
      if (detail === 'queue')
        parts.push(
          counts.waiting + ' awaiting wake',
          counts.notified + ' notified',
        );
    }
    return parts.join(' · ');
  }

  private control(ctx: Context, agent: string, verb: Action) {
    const state = this.scheduler.inspect(agent);
    if (verb === 'pause' || verb === 'resume') {
      this.scheduler.pause(agent, verb === 'pause');
      return (
        agent +
        (verb === 'pause'
          ? ' automatic wakes paused.'
          : ' automatic wakes resumed.')
      );
    }
    if (verb === 'stop') {
      const interrupt = this.scheduler.interruption(agent);
      if (!interrupt) return 'No running turn to stop.';
      ctx.afterCommit(interrupt);
      return 'Stop requested for ' + agent + '.';
    }
    if (state.busy) return agent + ' is busy.';
    if (state.blocked) return agent + ' has a dispatch awaiting review.';
    if (verb === 'reset') {
      this.core.db
        .prepare('DELETE FROM platform_threads WHERE actor=?')
        .run(agent);
      return agent + ' will start a fresh thread on the next wake.';
    }
    if (state.paused)
      return agent + ' is paused. Resume automatic wakes first.';
    return this.core.requestWake(agent, ctx.actor, ctx.room, ctx.externalAuthor)
      ? 'Inbox check requested for ' + agent + '.'
      : 'No pending messages for ' + agent + ' in this channel.';
  }

  /** Private console responses stay with the caller. Only an explicit send creates mail. */
  privateCommand(actor: string, room: string, text: string) {
    const result = this.execute(
      { actor, room, afterCommit: (action) => action() },
      text,
    );
    if (!result) throw new ToolError('Command unavailable');
    if ('reply' in result) return result;
    const dm = result.mode === 'dm';
    return this.core.send(
      actor,
      {
        text: result.text,
        to: dm ? '@' + result.targets[0] : '#' + room,
        mentions: dm ? [] : result.targets.map((id) => '@' + id),
        wake: dm || result.mode === 'send',
      },
      result.mode === 'tell',
    );
  }
}
