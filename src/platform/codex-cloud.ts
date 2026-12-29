import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { workerEnvironment } from '../octagon/gpt-plan';
import { SteerUnavailableError } from './scheduler';
import type { AgentRuntime, TurnRef } from './types';

type Steer = NonNullable<AgentRuntime['steer']>;

const inactive = () => new SteerUnavailableError('No active Codex Cloud turn');

const reasons = new Map([
  [20, 'cloud_stream_disconnected'],
  [21, 'cloud_stream_lagged'],
  [22, 'cloud_client_disconnected'],
  [23, 'cloud_turn_failed'],
  [24, 'cloud_input_required'],
  [25, 'cloud_turn_error'],
]);

// Read-only helper mode has no prompt or submission path. Never include
// provider output in errors or logs, even on malformed responses.
async function check(command: string, ref: TurnRef, signal: AbortSignal) {
  signal.throwIfAborted();
  const output = await new Promise<string | undefined>((resolve) => {
    const child = execFile(
      command,
      ['--status'],
      {
        cwd: homedir(),
        env: workerEnvironment({}),
        signal,
        timeout: 30000,
        killSignal: 'SIGKILL',
        maxBuffer: 4096,
      },
      (error, stdout) => resolve(error ? undefined : stdout),
    );
    child.stdin?.on('error', () => child.kill('SIGKILL'));
    child.stdin?.end(JSON.stringify(ref));
  });
  signal.throwIfAborted();
  if (output === undefined) return 'unavailable';
  try {
    const event = JSON.parse(output);
    if (
      event.thread === ref.thread &&
      event.turn === ref.turn &&
      ['completed', 'running', 'failed', 'missing'].includes(event.type)
    )
      return event.type as string;
  } catch {
    // Fail closed on a malformed or mismatched response.
  }
  return 'invalid';
}

/** The helper owns one Cloud attachment. Only control events cross stdout. */
export function createAttachedCloudRuntime(
  command: string,
  thread: string,
  reminder: (prompt: string) => string,
  log?: (event: string) => void,
): AgentRuntime {
  let active: Steer | undefined;
  return {
    steerRequiresWake: true,
    async recover(ref, shutdown) {
      const failure = new Error('Codex Cloud turn could not be verified');
      if (ref.thread !== thread || !ref.turn) {
        log?.('cloud_check_invalid');
        throw failure;
      }
      // Allow another hour of observation without holding the agent forever
      // if the provider keeps returning a stale in-progress turn.
      const signal = AbortSignal.any([shutdown, AbortSignal.timeout(3600000)]);
      let errors = 0;
      for (;;) {
        const status = await check(command, ref, signal);
        if (status === 'completed') return;
        if (status === 'running') {
          errors = 0;
        } else if (status === 'unavailable') {
          errors++;
          if (errors === 1) log?.('cloud_check_unavailable');
        } else {
          log?.('cloud_check_' + status);
          throw failure;
        }
        await delay(
          errors ? Math.min(300000, 5000 * 2 ** (errors - 1)) : 15000,
          undefined,
          { signal },
        );
      }
    },
    async steer(prompt, signal) {
      if (!active) throw inactive();
      await active(prompt, signal);
    },
    async start(prompt, shutdown, track) {
      if (active) throw new Error('Codex Cloud turn already running');
      const signal = AbortSignal.any([shutdown, AbortSignal.timeout(3600000)]);
      signal.throwIfAborted();
      const child = spawn(command, [], {
        cwd: homedir(),
        env: workerEnvironment({}),
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      let turn: string | undefined;
      let canCheck = false;
      let completed = false;
      let stopped = false;
      let buffer = '';
      let pending:
        | {
            id: string;
            prompt: string;
            resolve: () => void;
            reject: (error: Error) => void;
          }
        | undefined;
      const failure = new Error('Codex Cloud dispatch not confirmed');

      function stop() {
        if (stopped) return;
        stopped = true;
        child.kill('SIGKILL');
      }

      function submit() {
        if (turn && pending)
          child.stdin.write(
            JSON.stringify({
              id: pending.id,
              expected: turn,
              prompt: reminder(pending.prompt),
            }) + '\n',
          );
      }

      active = async (message, abort) => {
        if (completed || stopped) throw inactive();
        if (pending) throw new Error('Cloud reminder already pending');
        abort.throwIfAborted();
        const deadline = AbortSignal.any([abort, AbortSignal.timeout(60000)]);
        deadline.addEventListener('abort', stop, { once: true });
        try {
          await new Promise<void>((resolve, reject) => {
            pending = { id: randomUUID(), prompt: message, resolve, reject };
            // Mail can arrive before Cloud has confirmed the start.
            submit();
          });
        } finally {
          deadline.removeEventListener('abort', stop);
        }
      };

      function receive(line: string) {
        const event = JSON.parse(line);
        if (
          completed ||
          event.thread !== thread ||
          typeof event.turn !== 'string' ||
          !event.turn
        )
          throw failure;
        if (!turn) {
          if (event.type !== 'started') throw failure;
          turn = event.turn;
          canCheck = event.canCheck === true;
          if (canCheck) track?.({ thread, turn: event.turn });
          submit();
          return;
        }
        if (event.type === 'completed' && event.turn === turn) {
          if (event.source === 'history')
            log?.('cloud_completion_from_history');
          completed = true;
          return;
        }
        if (!pending || event.id !== pending.id) throw failure;
        if (
          event.type === 'continued' &&
          event.previous === turn &&
          event.turn !== turn
        ) {
          turn = event.turn;
          if (canCheck) track?.({ thread, turn: event.turn });
          log?.('cloud_follow_up_started');
          pending.resolve();
        } else if (event.turn === turn && event.type === 'steered') {
          log?.('cloud_turn_steered');
          pending.resolve();
        } else if (event.turn === turn && event.type === 'inactive') {
          pending.reject(inactive());
        } else throw failure;
        pending = undefined;
      }

      signal.addEventListener('abort', stop, { once: true });
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        if (stopped) return;
        try {
          buffer += chunk;
          let end: number;
          while ((end = buffer.indexOf('\n')) !== -1) {
            if (end > 4096) throw failure;
            receive(buffer.slice(0, end));
            buffer = buffer.slice(end + 1);
          }
          if (buffer.length > 4096) throw failure;
        } catch {
          canCheck = false;
          log?.('cloud_protocol_error');
          stop();
        }
      });
      child.on('error', stop);
      child.stdout.on('error', stop);
      // The helper may close its input just as we write. Its ordered completion
      // event and exit code decide whether a late reminder can safely be skipped.
      child.stdin.on('error', (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EPIPE') stop();
      });
      try {
        const closed = new Promise<number | null>((resolve) =>
          child.once('close', resolve),
        );
        child.stdin.write(
          JSON.stringify({ thread, prompt: reminder(prompt) }) + '\n',
        );
        const code = await closed;
        if (code !== 0 || stopped || !completed || buffer) {
          if (!shutdown.aborted) {
            log?.(
              signal.aborted
                ? 'cloud_tracking_timeout'
                : (reasons.get(code ?? -1) ?? 'cloud_helper_interrupted'),
            );
            if (!canCheck || code === 23 || code === 24) track?.();
          }
          throw failure;
        }
        pending?.reject(inactive());
        pending = undefined;
      } finally {
        active = undefined;
        signal.removeEventListener('abort', stop);
        pending?.reject(failure);
      }
    },
  };
}
