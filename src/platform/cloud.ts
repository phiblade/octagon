import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { workerEnvironment } from '../octagon/gpt-plan';
import { createAttachedCloudRuntime } from './codex-cloud';
import { inboxPolicy, replyPolicy } from './instructions';
import type { AgentRuntime, RuntimeConfig } from './types';

type Cloud = Extract<RuntimeConfig, { type: 'claude_cloud' | 'codex_cloud' }>;

/** Resume the operator-selected cloud conversation. Never fall back to a local turn. */
export function createCloudRuntime(
  runtime: Cloud,
  instructions: string,
  log?: (event: string) => void,
): AgentRuntime {
  const claude = runtime.type === 'claude_cloud';
  const session = runtime.session_id;
  const reminder = (prompt: string) =>
    [
      prompt,
      'python3 -I "$HOME/.local/share/octagon/octagon.py" check_messages',
      'Stop if unavailable. Never open credentials. ' +
        inboxPolicy +
        ' ' +
        replyPolicy,
      instructions,
    ]
      .filter(Boolean)
      .join('\n');
  if (!claude && runtime.steer_command)
    return createAttachedCloudRuntime(
      runtime.steer_command,
      session,
      reminder,
      log,
    );
  return {
    queued: claude,
    start: (prompt, shutdown) =>
      sendCloudPrompt(runtime, reminder(prompt), shutdown),
  };
}

export async function sendCloudPrompt(
  runtime: Pick<Cloud, 'type' | 'session_id' | 'command'> & { model?: string },
  input: string,
  shutdown: AbortSignal,
  reportModel?: (model: unknown) => void,
) {
  const claude = runtime.type === 'claude_cloud';
  const session = runtime.session_id;
  const args = claude
    ? [
        '-p',
        '--cloud',
        session,
        '--output-format',
        'json',
        ...(runtime.model ? ['--model', runtime.model] : []),
      ]
    : [
        'exec',
        '--cloud',
        '--skip-git-repo-check',
        '--json',
        'resume',
        session,
        '-',
      ];
  const signal = AbortSignal.any([shutdown, AbortSignal.timeout(3600000)]);
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const child = spawn(runtime.command, args, {
      cwd: homedir(),
      env: workerEnvironment({}),
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const failure = new Error('Cloud session dispatch failed');
    let kill: ReturnType<typeof setTimeout> | undefined;
    let output = '';

    function stop() {
      if (kill) return;
      child.kill('SIGTERM');
      kill = setTimeout(() => child.kill('SIGKILL'), 5000);
      kill.unref();
    }

    signal.addEventListener('abort', stop, { once: true });
    child.on('error', () => reject(failure));
    child.stdin.on('error', stop);
    child.stdout.on('error', stop);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (output.length + chunk.length > 4 * 1024 * 1024) stop();
      else output += chunk;
    });
    child.once('close', (code) => {
      signal.removeEventListener('abort', stop);
      clearTimeout(kill);
      if (!kill && code === 0) {
        try {
          // Claude acknowledges queueing. Codex streams the resumed turn through completion.
          if (claude) {
            const result = JSON.parse(output);
            if (result.ok === true && result.session_id === session) {
              reportModel?.(result.model);
              return resolve();
            }
          } else {
            const events = output
              .trim()
              .split('\n')
              .map((line) => JSON.parse(line));
            if (
              events[0]?.type === 'thread.started' &&
              events[0]?.thread_id === session &&
              events.at(-1)?.type === 'turn.completed' &&
              !events.some(
                (e) => e.type === 'turn.failed' || e.type === 'error',
              )
            ) {
              reportModel?.(events[0].model);
              reportModel?.(events.at(-1).model);
              return resolve();
            }
          }
        } catch {
          // Never log provider output, which may include tool results.
        }
      }
      reject(failure);
    });
    child.stdin.end(input + '\n');
  });
}
