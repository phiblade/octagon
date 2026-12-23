import { ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import {
  AgentReply,
  AgentTurnTerminated,
  AgentTransport,
  Batch,
  PermanentFailure,
  Reconciliation,
  RetryLater,
} from '../native/types';
import { responseInstructions } from './dm-protocol';
import { AgentSandbox, OctagonConfig } from './config';
import { externalFailure, SafeDiagnosticError } from './diagnostics';
import { ConversationStore } from './store';

interface RpcResponse {
  id?: number;
  result?: unknown;
  error?: { code?: number; message?: string };
  method?: string;
  params?: unknown;
}

interface ThreadItem {
  type: string;
  id?: string;
  text?: string;
  clientId?: string | null;
}

interface Turn {
  id: string;
  status: 'completed' | 'interrupted' | 'failed' | 'inProgress';
  error?: { message?: string } | null;
  items: ThreadItem[];
}

interface ThreadResult {
  thread: { id: string; turns?: Turn[] };
}

export interface GptPlanLocalAppServer {
  startThread(input: {
    model: string;
    effort?: string;
    instructions: string;
    workspace: string;
    sandbox?: AgentSandbox;
    fast?: boolean;
  }): Promise<string>;
  resumeThread(input: {
    threadId: string;
    model: string;
    effort?: string;
    instructions: string;
    workspace: string;
    sandbox?: AgentSandbox;
    fast?: boolean;
  }): Promise<string>;
  runTurn(
    threadId: string,
    input: string,
    batchId: string,
    instructions: string,
    effort: string | undefined,
    signal: AbortSignal,
  ): Promise<{ text: string; turnId: string }>;
  findTurn(
    threadId: string,
    batchId: string,
  ): Promise<{ text: string; turnId: string } | undefined>;
  close(): Promise<void>;
}

interface Deferred {
  method: string;
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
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

export function workerEnvironment(secrets: Record<string, string>) {
  const environment: NodeJS.ProcessEnv = {};
  for (const name of operationalEnvironment)
    if (process.env[name] !== undefined) environment[name] = process.env[name];
  return Object.assign(environment, secrets);
}

export class CodexTurnInactiveError extends Error {}

export class CodexClientClosedError extends Error {}

/** A minimal newline-delimited JSON-RPC client for one local Codex worker. */
export class CodexAppServer implements GptPlanLocalAppServer {
  private readonly process: ChildProcessWithoutNullStreams;
  private readonly events = new EventEmitter();
  private readonly pending = new Map<number, Deferred>();
  private readonly completed = new Map<string, Turn>();
  private readonly configuredThreads = new Set<string>();
  private nextId = 1;
  private initialized: Promise<void>;
  private closed = false;
  private readonly requestTimeoutMs: number;

  constructor(input: {
    command: string;
    workspace: string;
    secrets: Record<string, string>;
    signal: AbortSignal;
    timeoutMs: number;
    spawnProcess?: typeof spawn;
    octagonMcpUrl?: string;
  }) {
    this.requestTimeoutMs = input.timeoutMs;
    const environment = workerEnvironment(input.secrets);
    const args = ['app-server', '--listen', 'stdio://'];
    if (input.octagonMcpUrl)
      args.push(
        '-c',
        // The unattended worker cannot answer prompts. Grant only Octagon's two writes.
        `mcp_servers.octagon={ url = ${JSON.stringify(input.octagonMcpUrl)}, bearer_token_env_var = "OCTAGON_MCP_TOKEN", required = true, tools = { send_message = { approval_mode = "approve" }, acknowledge_messages = { approval_mode = "approve" } } }`,
      );
    this.process = (input.spawnProcess ?? spawn)(input.command, args, {
      cwd: input.workspace,
      env: environment,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    createInterface({ input: this.process.stdout }).on('line', (line) =>
      this.receive(line),
    );
    // Consume diagnostics so a noisy child cannot block. Never forward raw output:
    // a local tool may accidentally print a configured credential.
    this.process.stderr.resume();
    this.process.once('error', (error: NodeJS.ErrnoException) =>
      this.fail(
        error.code === 'ENOENT'
          ? new PermanentFailure(
              existsSync(input.workspace)
                ? `Codex executable not found: ${input.command}`
                : `Codex workspace not found: ${input.workspace}`,
            )
          : new Error('Codex app-server failed'),
      ),
    );
    this.process.once('exit', (code) =>
      this.fail(
        new SafeDiagnosticError(
          `Codex app-server stopped${code === null ? '' : ` (exit ${code})`}`,
        ),
      ),
    );
    input.signal.addEventListener('abort', () => void this.close(), {
      once: true,
    });
    this.initialized = this.initialize();
  }

  private async initialize(): Promise<void> {
    await this.request('initialize', {
      clientInfo: { name: 'octagon', title: 'Octagon', version: '1.0.1' },
      capabilities: { experimentalApi: false, requestAttestation: false },
    });
    this.notify('initialized');
  }

  private receive(line: string): void {
    let message: RpcResponse;
    try {
      message = JSON.parse(line) as RpcResponse;
    } catch {
      this.fail(new Error('Codex app-server returned invalid JSON'));
      return;
    }
    if (message.id !== undefined) {
      const deferred = this.pending.get(message.id);
      if (!deferred) return;
      this.pending.delete(message.id);
      clearTimeout(deferred.timer);
      if (
        deferred.method === 'turn/steer' &&
        typeof message.error?.message === 'string' &&
        /^(?:no active turn(?: to steer)?|turn (?:is )?(?:not|no longer) active)\.?$/i.test(
          message.error.message,
        )
      )
        deferred.reject(new CodexTurnInactiveError('No active Codex turn'));
      else if (message.error)
        deferred.reject(
          new SafeDiagnosticError(
            `Codex app-server ${deferred.method} failed${
              Number.isSafeInteger(message.error.code)
                ? ` (code ${message.error.code})`
                : ''
            }`,
          ),
        );
      else deferred.resolve(message.result);
      return;
    }
    if (!message.method) return;
    if (message.method === 'turn/completed') {
      const params = message.params as { turn?: Turn } | undefined;
      if (params?.turn?.id) this.completed.set(params.turn.id, params.turn);
    }
    this.events.emit(message.method, message.params);
  }

  private fail(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const deferred of this.pending.values()) {
      clearTimeout(deferred.timer);
      deferred.reject(error);
    }
    this.pending.clear();
    this.events.emit('stopped', error);
  }

  private notify(method: string, params?: unknown): void {
    if (this.closed) throw new Error('Codex app-server is closed');
    this.process.stdin.write(`${JSON.stringify({ method, params })}\n`);
  }

  private request(method: string, params: unknown): Promise<unknown> {
    if (this.closed)
      return Promise.reject(
        new CodexClientClosedError('Codex app-server is closed'),
      );
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new SafeDiagnosticError(`Codex app-server ${method} timed out`));
      }, this.requestTimeoutMs);
      timer.unref();
      this.pending.set(id, { method, resolve, reject, timer });
      this.process.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  }

  private threadParams(input: {
    model: string;
    instructions: string;
    workspace: string;
    sandbox?: AgentSandbox;
    fast?: boolean;
  }) {
    return {
      model: input.model,
      cwd: input.workspace,
      approvalPolicy: 'never',
      sandbox: input.sandbox ?? 'workspace-write',
      serviceTier: input.fast ? 'priority' : null,
      developerInstructions: input.instructions,
    };
  }

  async startThread(input: {
    model: string;
    effort?: string;
    instructions: string;
    workspace: string;
    sandbox?: AgentSandbox;
    fast?: boolean;
  }): Promise<string> {
    await this.initialized;
    const result = (await this.request(
      'thread/start',
      this.threadParams(input),
    )) as ThreadResult;
    if (!result?.thread?.id) throw new Error('Codex returned no thread ID');
    this.configuredThreads.add(result.thread.id);
    return result.thread.id;
  }

  async resumeThread(input: {
    threadId: string;
    model: string;
    effort?: string;
    instructions: string;
    workspace: string;
    sandbox?: AgentSandbox;
    fast?: boolean;
  }): Promise<string> {
    await this.initialized;
    const result = (await this.request('thread/resume', {
      threadId: input.threadId,
      ...this.threadParams(input),
      excludeTurns: true,
    })) as ThreadResult;
    if (result?.thread?.id !== input.threadId)
      throw new Error('Codex resumed a different thread');
    this.configuredThreads.delete(input.threadId);
    return result.thread.id;
  }

  private waitForTurn(turnId: string, signal: AbortSignal): Promise<Turn> {
    signal.throwIfAborted();
    const existing = this.completed.get(turnId);
    if (existing) return Promise.resolve(existing);
    if (this.closed)
      return Promise.reject(new Error('Codex app-server stopped'));
    return new Promise((resolve, reject) => {
      const complete = (params: { turn?: Turn }) => {
        if (params.turn?.id !== turnId) return;
        cleanup();
        resolve(params.turn);
      };
      const stopped = (error: Error) => {
        cleanup();
        reject(error);
      };
      const aborted = () => {
        cleanup();
        reject(new Error('Codex turn observer stopped'));
      };
      const cleanup = () => {
        this.events.off('turn/completed', complete);
        this.events.off('stopped', stopped);
        signal.removeEventListener('abort', aborted);
      };
      this.events.on('turn/completed', complete);
      this.events.once('stopped', stopped);
      signal.addEventListener('abort', aborted, { once: true });
    });
  }

  private result(turn: Turn): { text: string; turnId: string } {
    if (turn.status === 'interrupted' || turn.status === 'failed')
      throw new AgentTurnTerminated(turn.status);
    if (turn.status !== 'completed')
      throw new PermanentFailure('GPT plan turn did not complete');
    const message = [...turn.items]
      .reverse()
      .find((item) => item.type === 'agentMessage' && item.text?.trim());
    if (!message?.text) throw new Error('GPT plan returned no final text');
    return { text: message.text, turnId: turn.id };
  }

  async runTurn(
    threadId: string,
    input: string,
    batchId: string,
    instructions: string,
    effort: string | undefined,
    signal: AbortSignal,
  ): Promise<{ text: string; turnId: string }> {
    const turnId = await this.beginTurn(
      threadId,
      input,
      batchId,
      instructions,
      effort,
    );
    return this.result(await this.waitForTurn(turnId, signal));
  }

  async beginTurn(
    threadId: string,
    input: string,
    batchId: string,
    instructions: string,
    effort?: string,
  ): Promise<string> {
    await this.initialized;
    const response = (await this.request('turn/start', {
      threadId,
      clientUserMessageId: batchId,
      input: [{ type: 'text', text: input, text_elements: [] }],
      ...(!this.configuredThreads.has(threadId)
        ? { developerInstructions: instructions }
        : {}),
      ...(effort ? { effort } : {}),
    })) as { turn?: Turn };
    if (!response?.turn?.id) throw new Error('Codex returned no turn ID');
    this.configuredThreads.add(threadId);
    return response.turn.id;
  }

  /** A tool-only turn can succeed without producing any assistant text. */
  async awaitCompletion(turnId: string, signal: AbortSignal): Promise<void> {
    const turn = await this.waitForTurn(turnId, signal);
    this.completed.delete(turnId);
    if (turn.status !== 'completed')
      throw new Error('Codex turn did not complete');
  }

  async steerTurn(
    threadId: string,
    expectedTurnId: string,
    input: string,
  ): Promise<void> {
    if (this.completed.has(expectedTurnId))
      throw new CodexTurnInactiveError('Codex turn already completed');
    await this.request('turn/steer', {
      threadId,
      expectedTurnId,
      input: [{ type: 'text', text: input, text_elements: [] }],
    });
  }

  async findTurn(
    threadId: string,
    batchId: string,
  ): Promise<{ text: string; turnId: string } | undefined> {
    await this.initialized;
    const result = (await this.request('thread/read', {
      threadId,
      includeTurns: true,
    })) as ThreadResult;
    const turn = [...(result.thread.turns ?? [])]
      .reverse()
      .find((candidate) =>
        candidate.items.some(
          (item) => item.type === 'userMessage' && item.clientId === batchId,
        ),
      );
    if (turn?.status === 'inProgress')
      throw new RetryLater('Codex turn is still running', 15000);
    return turn ? this.result(turn) : undefined;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.fail(new CodexClientClosedError('Codex app-server stopped'));
    this.process.kill('SIGTERM');
  }
}

export interface GptPlanLocalPoolOptions {
  signal: AbortSignal;
  timeoutMs: number;
  secretValues: Record<string, Record<string, string>>;
  createClient?: (input: {
    command: string;
    workspace: string;
    secrets: Record<string, string>;
    signal: AbortSignal;
    timeoutMs: number;
  }) => GptPlanLocalAppServer;
}

/** Own one app-server process and one durable thread for each plan agent. */
export class GptPlanLocalPool {
  private readonly clients = new Map<string, GptPlanLocalAppServer>();

  constructor(
    private readonly config: OctagonConfig,
    private readonly store: ConversationStore,
    private readonly options: GptPlanLocalPoolOptions,
  ) {}

  async initialize(): Promise<void> {
    let initializing: string | undefined;
    try {
      this.store.syncRoles(this.config);
      for (const [id, agent] of Object.entries(this.config.agents)) {
        if (agent.agent.type !== 'gpt-plan-local') continue;
        initializing = id;
        const account = this.config.accounts[agent.account];
        const workspace = agent.agent.workspace ?? process.cwd();
        const configuredId = agent.agent.thread_id;
        let state = this.store.auditProviderState(
          id,
          'gpt-plan-local',
          agent.agent.id,
          configuredId,
        );
        const secrets = Object.fromEntries(
          agent.secrets.map((alias) => [
            this.config.secrets[alias].expose_as,
            this.options.secretValues[id]?.[alias],
          ]),
        );
        if (Object.values(secrets).some((value) => !value))
          throw new Error(`Missing configured secret for agent ${id}`);
        const client = (
          this.options.createClient ?? ((input) => new CodexAppServer(input))
        )({
          command: account.codex_command ?? 'codex',
          workspace,
          secrets: secrets as Record<string, string>,
          signal: this.options.signal,
          timeoutMs: this.options.timeoutMs,
        });
        this.clients.set(id, client);
        const instructions = [
          this.store.roleInstructions(id),
          responseInstructions,
        ]
          .filter((value): value is string => value !== undefined)
          .join('\n\n');
        const input = {
          model: agent.agent.id,
          effort: agent.agent.effort,
          instructions,
          workspace,
          sandbox: agent.agent.sandbox ?? 'workspace-write',
          fast: agent.agent.fast ?? false,
        };
        const threadId = state.remote_id
          ? await client.resumeThread({ threadId: state.remote_id, ...input })
          : await client.startThread(input);
        if (!state.remote_id)
          state = this.store.saveProviderState(id, threadId);
        if (state.remote_id !== threadId)
          throw new Error(`Codex thread identity changed for agent ${id}`);
        if (state.target !== agent.agent.id)
          this.store.saveProviderTarget(id, agent.agent.id);
      }
    } catch (error) {
      await this.close();
      if (
        error instanceof PermanentFailure ||
        error instanceof SafeDiagnosticError
      )
        throw new SafeDiagnosticError(
          `Cannot initialize ChatGPT-plan agent ${initializing}: ${error.message}`,
        );
      throw externalFailure(
        `Cannot initialize ChatGPT-plan agent${initializing ? ` ${initializing}` : ''}`,
        error,
      );
    }
  }

  client(id: string): GptPlanLocalAppServer {
    const client = this.clients.get(id);
    if (!client) throw new Error('GPT plan agent is not initialized');
    return client;
  }

  async close(): Promise<void> {
    await Promise.allSettled(
      [...this.clients.values()].map((client) => client.close()),
    );
    this.clients.clear();
  }
}

export class OctagonGptPlanLocal implements AgentTransport {
  private readonly threadId: string;

  constructor(
    private readonly store: ConversationStore,
    private readonly id: string,
    private readonly client: GptPlanLocalAppServer,
    private readonly timeoutMs: number,
    identityStore: ConversationStore = store,
  ) {
    const agent = store.config.agents[id];
    if (!agent || agent.agent.type !== 'gpt-plan-local')
      throw new Error(
        'GPT plan local transport requires a gpt-plan-local agent',
      );
    const state = identityStore.providerState(id);
    if (!state?.remote_id || state.type !== 'gpt-plan-local')
      throw new Error('GPT plan thread is not initialized');
    this.threadId = state.remote_id;
  }

  private check(agentId: string, batch: Batch): void {
    if (
      agentId !== this.store.config.agents[this.id].agent.id ||
      batch.bridge_id !== this.id
    )
      throw new PermanentFailure('agent identity does not match the exchange');
  }

  async send(agentId: string, batch: Batch): Promise<AgentReply> {
    this.check(agentId, batch);
    const timeout = AbortSignal.timeout(this.timeoutMs);
    try {
      const instructions = [
        this.store.roleInstructions(this.id),
        responseInstructions,
      ].join('\n\n');
      const result = await this.client.runTurn(
        this.threadId,
        batch.payload,
        batch.id,
        instructions,
        this.store.config.agents[this.id].agent.effort,
        timeout,
      );
      return { text: result.text, nativeId: result.turnId };
    } catch (error) {
      if (error instanceof PermanentFailure) throw error;
      // The worker may continue after Octagon loses its observer. Reconcile by
      // the durable clientUserMessageId before any retry.
      throw new Error('GPT plan turn interrupted; outcome unknown');
    }
  }

  async reconcile(
    agentId: string,
    batch: Batch,
  ): Promise<Reconciliation<AgentReply>> {
    this.check(agentId, batch);
    try {
      const result = await this.client.findTurn(this.threadId, batch.id);
      return result
        ? {
            status: 'found',
            result: { text: result.text, nativeId: result.turnId },
          }
        : { status: 'unknown' };
    } catch (error) {
      if (error instanceof AgentTurnTerminated || error instanceof RetryLater)
        throw error;
      return { status: 'unknown' };
    }
  }
}
