import { promisify, stripVTControlCharacters } from 'node:util';
import { execFile, spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { workerEnvironment } from '../octagon/gpt-plan';
import { cloudSessions } from './config';

export type Provider = keyof typeof cloudSessions;

export const commandFor = (provider: Provider) =>
  provider === 'claude_cloud' ? 'claude' : 'codex';

export class BeforeLaunchError extends Error {}

const execute = promisify(execFile);

export async function checkCheckout(cwd: string, repo: string, steer?: string) {
  const git = async (...args: string[]) =>
    (
      await execute('git', args, {
        cwd,
        env: workerEnvironment({
          GIT_TERMINAL_PROMPT: '0',
          GIT_OPTIONAL_LOCKS: '0',
        }),
        encoding: 'utf8',
        timeout: 4000,
      })
    ).stdout.trim();
  try {
    const [remote, changes, branch, commit] = await Promise.all([
      git('remote', 'get-url', 'origin'),
      git('status', '--porcelain', '--untracked-files=normal'),
      git('branch', '--show-current'),
      git('rev-parse', '--verify', 'HEAD'),
    ]);
    const origin = remote.replace(/\.git$/i, '').toLowerCase();
    if (
      !['https://github.com/', 'git@github.com:', 'ssh://git@github.com/'].some(
        (base) => origin === base + repo.toLowerCase(),
      ) ||
      changes ||
      !branch ||
      !commit
    )
      throw new Error();
  } catch {
    throw new BeforeLaunchError(
      'Use --checkout with a clean, committed branch of ' + repo + ' on GitHub',
    );
  }
  if (steer) {
    try {
      if (!statSync(steer).isFile()) throw new Error();
      accessSync(steer, constants.X_OK);
    } catch {
      throw new BeforeLaunchError(
        'Check the path and permissions of the Codex steering helper.',
      );
    }
  }
}

export interface Launch {
  provider: Provider;
  model: string;
  checkout: string;
  environment: string;
}

// Templates and saved jobs may use a display version such as opus-5.6.
// Claude Cloud requires the full ID for pinned versions. Preserve aliases,
// custom IDs and other providers' model names.
export function cloudModel(provider: Provider, model: string) {
  return provider === 'claude_cloud'
    ? model.replace(/^(opus|sonnet|haiku)-(\d+)\.(\d+)$/, 'claude-$1-$2-$3')
    : model;
}

export function checkLaunch(job: Launch) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,149}$/.test(job.model))
    throw new Error('Use a provider model ID in the template');
  if (job.provider === 'codex_cloud' && !job.environment)
    throw new Error(
      'Specify --codex-env or OCTAGON_CODEX_ENV with a published Codex environment ID',
    );
}

// Only an ID emitted by the provider is a launch receipt. Save it before
// waiting for completion: an interrupted turn may already have a paid session.
export async function launchCloud(
  job: Launch,
  prompt: string,
  signal: AbortSignal,
  record: (id: string, model?: string) => void,
) {
  checkLaunch(job);
  signal.throwIfAborted();
  const claude = job.provider === 'claude_cloud';
  const modelId = cloudModel(job.provider, job.model);
  const args = claude
    ? ['--cloud', prompt, '--model', modelId]
    : [
        'exec',
        '--cloud',
        '--env',
        job.environment,
        '--model',
        modelId,
        '--json',
        '-',
      ];
  // Claude's creation command requires a terminal, even with a description.
  // Use a PTY without a transcript. Never answer interactive prompts.
  const env = workerEnvironment(claude ? { COLUMNS: '240', LINES: '40' } : {});
  let command = commandFor(job.provider);
  if (claude && process.platform === 'darwin') {
    command = '/usr/bin/script';
    args.unshift('-q', '/dev/null', 'claude');
  } else if (claude && process.platform === 'linux') {
    // util-linux script takes a shell command. Keep all user input out of it.
    command = '/usr/bin/script';
    Object.assign(env, {
      SHELL: '/bin/sh',
      SETUP_PROMPT: prompt,
      SETUP_MODEL: modelId,
    });
    args.splice(
      0,
      args.length,
      '-qec',
      'exec claude --cloud "$SETUP_PROMPT" --model "$SETUP_MODEL"',
      '/dev/null',
    );
  }
  const child = spawn(command, args, {
    cwd: job.checkout,
    env,
    stdio: [claude ? 'ignore' : 'pipe', 'pipe', claude ? 'pipe' : 'ignore'],
  });
  let id: string | undefined;
  let model: string | undefined;
  let completed = false;
  let failure: Error | undefined;
  let timer: NodeJS.Timeout | undefined;
  const stop = (message: string, beforeLaunch = false) => {
    if (failure) return;
    failure =
      beforeLaunch && !id ? new BeforeLaunchError(message) : new Error(message);
    child.kill('SIGTERM');
    timer = setTimeout(() => child.kill('SIGKILL'), 3000);
    timer.unref();
  };
  const cancel = () => stop('Cloud launch interrupted');
  signal.addEventListener('abort', cancel, { once: true });
  const accept = (session: unknown, observed?: unknown) => {
    if (failure) return;
    const parsed = cloudSessions[job.provider].safeParse(session);
    if (!parsed.success || (id && parsed.data !== id))
      return stop('Ambiguous provider session ID');
    if (
      typeof observed === 'string' &&
      /^[A-Za-z0-9_.:-]{1,150}$/.test(observed)
    )
      model = observed;
    if (id && !observed) return;
    try {
      record(parsed.data, model);
      id = parsed.data;
    } catch {
      stop('Session could not be reserved. Check for an existing pairing.');
    }
  };
  let total = 0;

  function readLine(line: string) {
    if (!line.trim() || failure) return;
    if (claude) {
      const plain = stripVTControlCharacters(line);
      for (const match of plain.matchAll(
        /https:\/\/claude\.ai\/code\/((?:session|cse)_[a-zA-Z0-9]+)\b/g,
      ))
        accept(match[1]);
      if (!line.trim().startsWith('{')) return;
    }
    try {
      const event = JSON.parse(line);
      if (claude) {
        if (event.session_id) accept(event.session_id, event.model);
        if (event.ok === false) stop('Claude refused the cloud launch');
      } else if (event.type === 'thread.started')
        accept(event.thread_id, event.model);
      else if (event.type === 'turn.completed') {
        if (id && event.model) accept(id, event.model);
        completed = !!id;
      } else if (event.type === 'turn.failed' || event.type === 'error')
        stop('Codex Cloud turn failed');
    } catch {
      if (!claude) stop('Invalid Codex Cloud event stream');
    }
  }

  for (const stream of [child.stdout, child.stderr]) {
    if (!stream) continue;
    let pending = '';
    let terminal = '';
    stream.setEncoding('utf8');
    stream.on('error', cancel);
    stream.on('data', (chunk: string) => {
      if (failure) return;
      total += chunk.length;
      if (total > 4 * 1024 * 1024)
        return stop('Cloud launch output exceeded limit');
      if (claude && !id) {
        terminal = (terminal + chunk).slice(-8192);
        if (
          /Itrustthisfolder/i.test(
            stripVTControlCharacters(terminal).replace(/\s/g, ''),
          )
        )
          return stop(
            'Run claude once in the checkout to review folder trust, then resume.',
            true,
          );
      }
      const lines = (pending + chunk).split(/\r?\n/);
      pending = lines.pop()!;
      for (const line of lines) readLine(line);
    });
    stream.on('end', () => readLine(pending));
  }
  child.stdin?.on('error', cancel);
  child.stdin?.end(claude ? undefined : prompt + '\n');
  const code = await new Promise<number | null>((resolve) => {
    child.once('error', () =>
      stop('Provider CLI could not be started. Check the service PATH.', true),
    );
    child.once('close', resolve);
  });
  clearTimeout(timer);
  signal.removeEventListener('abort', cancel);
  if (failure) throw failure;
  if (code !== 0 || !id || (!claude && !completed))
    throw new Error(
      'Cloud launch unconfirmed. Check the signed-in provider and environment.',
    );
}
