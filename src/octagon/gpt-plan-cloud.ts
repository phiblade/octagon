import { spawn } from 'node:child_process';
import { Document } from 'yaml';
import {
  AgentReply,
  AgentTransport,
  Batch,
  PermanentFailure,
  Reconciliation,
} from '../native/types';
import { OctagonConfig } from './config';
import { externalFailure, SafeDiagnosticError } from './diagnostics';
import { ConversationStore } from './store';

type CloudTaskState = 'pending' | 'ready' | 'error' | 'applied';

export interface CloudTask {
  id: string;
  url: string;
}

export interface GptPlanCloudClient {
  check(environment: string): Promise<void>;
  submit(input: {
    environment: string;
    branch: string;
    attempts: number;
    prompt: string;
  }): Promise<CloudTask>;
  status(taskId: string): Promise<CloudTaskState>;
}

const operationalEnvironment = [
  'ALL_PROXY',
  'APPDATA',
  'CODEX_HOME',
  'COLORTERM',
  'COMSPEC',
  'HOME',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'LANG',
  'LC_ALL',
  'LOCALAPPDATA',
  'LOGNAME',
  'NODE_EXTRA_CA_CERTS',
  'NO_PROXY',
  'PATH',
  'PATHEXT',
  'PROGRAMDATA',
  'SHELL',
  'SSL_CERT_DIR',
  'SSL_CERT_FILE',
  'SYSTEMROOT',
  'TEMP',
  'TERM',
  'TMP',
  'TMPDIR',
  'USER',
  'USERPROFILE',
  'WINDIR',
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_RUNTIME_DIR',
] as const;

function commandEnvironment(): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const name of operationalEnvironment)
    if (process.env[name] !== undefined) result[name] = process.env[name];
  return result;
}

/** Invoke the public Codex Cloud CLI without exposing prompts in argv. */
export class CodexCloudCli implements GptPlanCloudClient {
  constructor(
    private readonly input: {
      command: string;
      cwd: string;
      timeoutMs: number;
      signal: AbortSignal;
      spawnProcess?: typeof spawn;
    },
  ) {}

  private run(args: string[], stdin?: string): Promise<string> {
    if (this.input.signal.aborted)
      return Promise.reject(new Error('Codex Cloud command stopped'));
    return new Promise((resolve, reject) => {
      const child = (this.input.spawnProcess ?? spawn)(
        this.input.command,
        args,
        {
          cwd: this.input.cwd,
          env: commandEnvironment(),
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
      let stdout = '';
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.input.signal.removeEventListener('abort', abort);
        if (error) reject(error);
        else resolve(stdout);
      };
      const abort = () => {
        child.kill('SIGTERM');
        finish(new Error('Codex Cloud command stopped'));
      };
      const timer = setTimeout(() => {
        child.kill('SIGTERM');
        finish(new Error('Codex Cloud command timed out'));
      }, this.input.timeoutMs);
      timer.unref();
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
        if (stdout.length > 65536) {
          child.kill('SIGTERM');
          finish(new Error('Codex Cloud command returned too much output'));
        }
      });
      // Never forward raw CLI diagnostics: they can contain task input or auth details.
      child.stderr.resume();
      child.once('error', (error: NodeJS.ErrnoException) => {
        finish(
          error.code === 'ENOENT'
            ? new PermanentFailure(
                `Codex executable not found: ${this.input.command}`,
              )
            : new Error('Cannot start Codex Cloud command'),
        );
      });
      child.once('exit', (code) => {
        if (code === 0 || /\[(PENDING|READY|ERROR|APPLIED)\]/.test(stdout))
          finish();
        else finish(new Error('Codex Cloud command failed'));
      });
      this.input.signal.addEventListener('abort', abort, { once: true });
      child.stdin.end(stdin);
    });
  }

  async check(environment: string): Promise<void> {
    try {
      await this.run([
        'cloud',
        'list',
        '--env',
        environment,
        '--limit',
        '1',
        '--json',
      ]);
    } catch (error) {
      if (error instanceof PermanentFailure) throw error;
      throw new PermanentFailure(
        'Codex Cloud is unavailable; run codex login and codex cloud locally to verify access',
      );
    }
  }

  async submit(input: {
    environment: string;
    branch: string;
    attempts: number;
    prompt: string;
  }): Promise<CloudTask> {
    const output = await this.run(
      [
        'cloud',
        'exec',
        '--env',
        input.environment,
        '--branch',
        input.branch,
        '--attempts',
        String(input.attempts),
        '-',
      ],
      input.prompt,
    );
    const match = output.match(
      /https:\/\/[^\s]+\/codex\/tasks\/([A-Za-z0-9_-]+)/,
    );
    if (!match) throw new Error('Codex Cloud returned no task identity');
    return { id: match[1], url: match[0] };
  }

  async status(taskId: string): Promise<CloudTaskState> {
    const output = await this.run(['cloud', 'status', taskId]);
    const state = output.match(/\[(PENDING|READY|ERROR|APPLIED)\]/)?.[1];
    if (!state) throw new Error('Codex Cloud returned an unknown task status');
    return state.toLowerCase() as CloudTaskState;
  }
}

export interface GptPlanCloudPoolOptions {
  signal: AbortSignal;
  timeoutMs: number;
  cwd?: string;
  createClient?: (input: {
    command: string;
    cwd: string;
    timeoutMs: number;
    signal: AbortSignal;
  }) => GptPlanCloudClient;
}

/** Audit cloud environments and own the authenticated CLI client for each agent. */
export class GptPlanCloudPool {
  private readonly clients = new Map<string, GptPlanCloudClient>();

  constructor(
    private readonly config: OctagonConfig,
    private readonly store: ConversationStore,
    private readonly options: GptPlanCloudPoolOptions,
  ) {}

  async initialize(): Promise<void> {
    let initializing: string | undefined;
    try {
      for (const [id, agent] of Object.entries(this.config.agents)) {
        if (agent.agent.type !== 'gpt-plan-cloud') continue;
        initializing = id;
        this.store.auditProviderState(
          id,
          'gpt-plan-cloud',
          agent.agent.environment!,
        );
        const account = this.config.accounts[agent.account];
        const input = {
          command: account.codex_command ?? 'codex',
          cwd: this.options.cwd ?? process.cwd(),
          timeoutMs: this.options.timeoutMs,
          signal: this.options.signal,
        };
        const client = this.options.createClient
          ? this.options.createClient(input)
          : new CodexCloudCli(input);
        await client.check(agent.agent.environment!);
        this.clients.set(id, client);
      }
    } catch (error) {
      this.clients.clear();
      if (
        error instanceof PermanentFailure ||
        error instanceof SafeDiagnosticError
      )
        throw error;
      throw externalFailure(
        `Cannot initialize ChatGPT-plan cloud agent${initializing ? ` ${initializing}` : ''}`,
        error,
      );
    }
  }

  client(id: string): GptPlanCloudClient {
    const client = this.clients.get(id);
    if (!client) throw new Error('GPT plan cloud agent is not initialized');
    return client;
  }

  close(): void {
    this.clients.clear();
  }
}

function reply(text: string): string {
  return new Document({ action: 'reply', text }).toString({ lineWidth: 0 });
}

function taskUrl(taskId: string): string {
  return `https://chatgpt.com/codex/tasks/${encodeURIComponent(taskId)}`;
}

function wait(delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new Error('Cloud polling stopped'));
  return new Promise((resolve, reject) => {
    const done = () => {
      signal.removeEventListener('abort', aborted);
      resolve();
    };
    const aborted = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', aborted);
      reject(new Error('Cloud polling stopped'));
    };

    const timer = setTimeout(done, delayMs);
    signal.addEventListener('abort', aborted, { once: true });
  });
}

/** Long-poll one durable Codex Cloud task without holding an HTTP connection. */
export class OctagonGptPlanCloud implements AgentTransport {
  constructor(
    private readonly store: ConversationStore,
    private readonly id: string,
    private readonly client: GptPlanCloudClient,
    private readonly signal: AbortSignal,
  ) {
    if (store.config.agents[id]?.agent.type !== 'gpt-plan-cloud')
      throw new Error(
        'GPT plan cloud transport requires a gpt-plan-cloud agent',
      );
  }

  private check(agentId: string, batch: Batch): void {
    if (
      agentId !== this.store.config.agents[this.id].agent.id ||
      batch.bridge_id !== this.id
    )
      throw new PermanentFailure('agent identity does not match the exchange');
  }

  private async outcome(taskId: string): Promise<AgentReply> {
    const settings = this.store.config.agents[this.id].agent;
    let state: CloudTaskState = 'pending';
    while (state === 'pending') {
      state = await this.client.status(taskId);
      if (state === 'ready' || state === 'applied')
        return {
          text: reply(
            `Codex Cloud task completed.\n${taskUrl(taskId)}\n\nThe public cloud CLI does not expose the task's final narrative; open the task to review its result.`,
          ),
          nativeId: taskId,
        };
      if (state === 'error')
        return {
          text: reply(`Codex Cloud task failed.\n${taskUrl(taskId)}`),
          nativeId: taskId,
        };
      if (state === 'pending')
        await wait(settings.poll_seconds! * 1000, this.signal);
    }
    throw new Error('Codex Cloud returned an unknown task state');
  }

  async send(agentId: string, batch: Batch): Promise<AgentReply> {
    this.check(agentId, batch);
    const settings = this.store.config.agents[this.id].agent;
    const prompt = [settings.instructions, batch.payload]
      .filter((value): value is string => value !== undefined)
      .join('\n\n');
    const task = await this.client.submit({
      environment: settings.environment!,
      branch: settings.branch!,
      attempts: settings.attempts!,
      prompt,
    });
    this.store.saveAgentNativeId(batch.id, task.id);
    return this.outcome(task.id);
  }

  async reconcile(
    agentId: string,
    batch: Batch,
  ): Promise<Reconciliation<AgentReply>> {
    this.check(agentId, batch);
    return batch.native_id
      ? { status: 'found', result: await this.outcome(batch.native_id) }
      : { status: 'unknown' };
  }
}
