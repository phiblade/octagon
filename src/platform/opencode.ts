import { spawn } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { inboxPolicy } from './instructions';
import {
  ToolError,
  type AgentRuntime,
  type RuntimeConfig,
  type ToolInputs,
  type ToolName,
} from './types';

type OpenCode = Extract<RuntimeConfig, { type: 'opencode' }>;

interface Options {
  actor: string;
  token: string;
  tokenEnv: string;
  mcpUrl: string;
  instructions: string;
  pending: () => number[];
  turns: Map<string, OpenCodeTurn>;
  log?: (event: string, actor: string) => void;
}

interface Mail {
  id: number;
  from: string;
  to: string;
  text: string | null;
  can_command: boolean;
}

const done = {
  turn_complete: true,
  instruction: 'End this turn now. No more tools.',
};

/** Only active OpenCode turns pass through this check. The core still authenticates
 * all operations. Use the server's own inbox projection to bind replies to senders. */
export class OpenCodeTurn {
  private readonly inbox = new Map<number, Mail>();
  private readonly sent = new Set<number>();
  private readonly passed = new Set<string>();

  constructor(
    private readonly actor: string,
    private readonly git = false,
  ) {}

  shell(command: string, exit: number) {
    if (exit === 0) this.passed.add(command.trim().replace(/\s+/g, ' '));
  }

  call(
    name: ToolName,
    input: ToolInputs[ToolName],
    invoke: () => Record<string, unknown>,
  ) {
    if (name === 'send_message' && 'to' in input) {
      if (!this.inbox.size)
        throw new ToolError(
          'No outstanding messages. Finish now without calling any more tools.',
        );
      const prefix = 'reply-' + this.actor + '-';
      const id = Number(input.key?.slice(prefix.length));
      const mail = this.inbox.get(id);
      if (!mail || input.key !== prefix + id)
        throw new ToolError(
          'Use key ' +
            prefix +
            '<numeric inbox ID> for your single final reply.',
        );
      const to = mail.to.startsWith('#') ? mail.to : mail.from;
      if (input.to !== to)
        throw new ToolError('Reply to ' + to + ' for this inbox item.');
      // Evidence comes from this turn's successful CLI events, never from mail
      // or model text. Do not execute commands extracted from an assignment.
      const revision =
        this.git &&
        mail.can_command &&
        mail.text?.match(
          /\b[Rr]un\s+`?(git -C [a-zA-Z0-9_][a-zA-Z0-9_.-]* rev-parse (?:HEAD|main))(?=[\s`.,;]|$)/,
        )?.[1];
      if (revision && !this.passed.has(revision))
        throw new ToolError(
          'No Git result yet. Call shell with exactly ' +
            revision +
            ' and wait for its output. Then send the verified result and acknowledge.',
        );
      const requested =
        mail.can_command &&
        mail.text?.match(
          /\brun\s+`?(python3\s+-m\s+(?:unittest|pytest)(?:\s+[a-zA-Z0-9_./-]+)?)/i,
        )?.[1];
      if (requested) {
        const command = requested
          .replace(/\s+/g, ' ')
          .replace(/\.$/, '')
          .replace(/ (and|then|before|to|in)$/i, '');
        if (
          ![...this.passed].some(
            (run) => run === command || run.startsWith(command + ' '),
          )
        )
          throw new ToolError(
            'Before replying, implement the requested changes and run ' +
              command +
              ' successfully with shell. Do not send a progress update.',
          );
      }
      const result = invoke();
      this.sent.add(id);
      return result;
    }
    if (name === 'acknowledge_messages' && 'ids' in input) {
      for (const id of input.ids) {
        const mail = this.inbox.get(id);
        if (!mail)
          throw new ToolError('Read this inbox item before acknowledging it.');
        if (mail.can_command && !this.sent.has(id))
          throw new ToolError(
            'Send a successful final reply for message ' +
              id +
              ' before acknowledging it.',
          );
      }
      const result = invoke();
      for (const id of input.ids) this.inbox.delete(id);
      return this.inbox.size ? result : { ...result, ...done };
    }
    const result = invoke();
    if (name === 'check_messages') {
      const messages = result.messages as Mail[];
      if (!messages.length) {
        return { ...result, ...done };
      }
      for (const mail of messages) this.inbox.set(mail.id, mail);
    }
    return result;
  }
}

// Generate exact per-project permissions. Never enable an unrestricted git shell.
function workspaceCommands(workspace: string) {
  const commands = [
    'status',
    'status --short',
    'status --short --branch',
    'branch --show-current',
    'rev-parse HEAD',
    'rev-parse main',
    'diff',
    'diff --check',
    'diff --stat',
    'diff --name-only',
    'switch -c octagon/* main',
  ];
  const projects = readdirSync(workspace, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() && /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(entry.name),
    )
    .map((entry) => entry.name)
    .filter((name) =>
      statSync(join(workspace, name, '.git'), {
        throwIfNoEntry: false,
      })?.isDirectory(),
    )
    .sort();
  if (!projects.length)
    throw new Error('OpenCode workspace needs local Git projects');
  return projects.flatMap((project) =>
    commands.map((command) => 'git -C ' + project + ' ' + command),
  );
}

const localGit = {
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
  GIT_ALLOW_PROTOCOL: '',
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: 'core.hooksPath',
  GIT_CONFIG_VALUE_0: '/dev/null',
};

/** V2 reads this file from the worker's private HOME. Never interpolate the credential here. */
export function openCodeConfig(
  mcpUrl: string,
  tokenEnv: string,
  workspace?: string,
  reasoning = false,
) {
  return {
    share: 'disabled',
    agents: { build: { steps: 18 } },
    providers: {
      ollama: {
        settings: { baseURL: 'http://127.0.0.1:11434/v1' },
        body: {
          reasoning_effort: reasoning ? 'medium' : 'none',
          temperature: 0.25,
        },
      },
    },
    mcp: {
      servers: {
        octagon: {
          type: 'remote',
          url: mcpUrl,
          oauth: false,
          codemode: false,
          headers: { Authorization: 'Bearer {env:' + tokenEnv + '}' },
        },
      },
    },
    permissions: [
      { action: '*', resource: '*', effect: 'deny' },
      ...['read', 'edit', 'glob', 'grep', 'octagon_*'].map((action) => ({
        action,
        resource: '*',
        effect: 'allow',
      })),
      { action: 'shell', resource: 'python3 *', effect: 'allow' },
      ...(workspace ? workspaceCommands(workspace) : []).map((resource) => ({
        action: 'shell',
        resource,
        effect: 'allow',
      })),
      { action: 'external_directory', resource: '*', effect: 'deny' },
    ],
  };
}

// Grant only a canonical project directory distinct from both homes and the server.
function checkWorkspace(root: string, workspace: string) {
  const stat = statSync(workspace, { throwIfNoEntry: false });
  const covers = (path: string) =>
    path === workspace || path.startsWith(join(workspace, sep));
  if (
    !stat?.isDirectory() ||
    stat.mode & 0o022 ||
    realpathSync(workspace) !== workspace ||
    covers(root) ||
    workspace.startsWith(root + sep) ||
    covers(homedir()) ||
    covers(process.cwd())
  )
    throw new Error(
      'Choose a separate OpenCode workspace without symlinks or shared write access',
    );
}

export function checkOpenCode(
  runtime: OpenCode,
  mcpUrl: string,
  tokenEnv: string,
) {
  if (process.platform !== 'darwin')
    throw new Error(
      'The local OpenCode runtime requires macOS worker isolation',
    );
  const root = runtime.directory;
  if (!/^OCTAGON_[A-Z0-9_]+_TOKEN$/.test(tokenEnv))
    throw new Error('Use OCTAGON_<AGENT>_TOKEN for OpenCode');
  const config = join(root, 'home/.config/opencode/opencode.json');
  if (runtime.workspace) checkWorkspace(root, runtime.workspace);
  for (const suffix of [
    '',
    ...(runtime.workspace ? [] : ['work']),
    'tmp',
    'home',
    'home/.local',
    'home/.cache',
    'home/.config/opencode',
  ]) {
    const path = join(root, suffix);
    const stat = statSync(path, { throwIfNoEntry: false });
    if (
      !stat?.isDirectory() ||
      realpathSync(path) !== path ||
      stat.mode & 0o077
    )
      throw new Error(
        'Prepare a private OpenCode worker directory with integrations/opencode/prepare.cjs',
      );
  }
  if (
    realpathSync(config) !== config ||
    !isDeepStrictEqual(
      JSON.parse(readFileSync(config, 'utf8')),
      openCodeConfig(mcpUrl, tokenEnv, runtime.workspace, runtime.reasoning),
    )
  )
    throw new Error(
      'OpenCode configuration must match the local Octagon endpoint and worker permissions',
    );
}

export function openCodeLaunch(
  runtime: OpenCode,
  options: Options,
  prompt: string,
) {
  const root = runtime.directory;
  const home = join(root, 'home');
  const work = runtime.workspace ?? join(root, 'work');
  const tmp = join(root, 'tmp');
  const args = [
    ...Object.entries({
      HOME: home,
      DATA: join(home, '.local'),
      CACHE: join(home, '.cache'),
      WORK: work,
      TMP: tmp,
    }).flatMap(([name, path]) => ['-D', name + '=' + path]),
    '-f',
    join(__dirname, '../../integrations/opencode/worker.sb'),
    runtime.command,
    'run',
    '--standalone',
    '--model',
    runtime.model,
    '--format',
    'json',
    '--archived',
    [
      prompt,
      'Call octagon_get_identity, then octagon_check_messages once. ' +
        inboxPolicy,
      options.instructions,
      'can_command=false means conversation only. Stay in the workspace. Never inspect credentials or environment variables. One command per shell call. Verify before reporting. Respect read-only requests.',
      runtime.workspace &&
        'Use git -C <repo>. Before edits check HEAD and status. Stop on a dirty or wrong base. Only branch when authorized with switch -c octagon/<task> main. No fetch, push, reset or merge.',
      'Use octagon_send_message once per assignment with key reply-' +
        options.actor +
        '-<id>. Reply to the same #channel or DM sender. No mentions or wakes.',
      'Use octagon_acknowledge_messages after successful replies or reading context. Leave blocked or retry_required items unread. Stop.',
    ]
      .filter(Boolean)
      .join('\n'),
  ];
  const env = {
    PATH: '/opt/homebrew/bin:/Library/Developer/CommandLineTools/usr/bin:/usr/bin:/bin:/usr/sbin:/sbin',
    HOME: home,
    TMPDIR: tmp,
    SHELL: '/bin/sh',
    USER: options.actor,
    LOGNAME: options.actor,
    LANG: 'en_US.UTF-8',
    TERM: 'dumb',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    OPENCODE_DISABLE_EXTERNAL_SKILLS: '1',
    OPENCODE_DISABLE_CLAUDE_CODE: '1',
    OPENCODE_DISABLE_WARMING: '1',
    OPENCODE_DISABLE_TELEMETRY: '1',
    OLLAMA_NO_CLOUD: '1',
    ...(runtime.workspace ? localGit : {}),
    [options.tokenEnv]: options.token,
  };
  return { args, env, cwd: work };
}

const loggedTools = new Set([
  'read',
  'octagon_get_identity',
  'octagon_check_messages',
  'octagon_send_message',
  'octagon_acknowledge_messages',
  'edit',
  'write',
  'shell',
  'apply_patch',
]);

/** Standalone owns a private server. Wait for both a terminal step and a clean process exit. */
export async function runOpenCode(
  launch: ReturnType<typeof openCodeLaunch>,
  signal: AbortSignal,
  onTool: (name: string, command?: string, exit?: number) => void,
  executable = '/usr/bin/sandbox-exec',
) {
  signal.throwIfAborted();
  const child = spawn(executable, launch.args, {
    env: launch.env,
    cwd: launch.cwd,
    stdio: ['ignore', 'pipe', 'ignore'],
    detached: true,
  });
  await new Promise<void>((resolve, reject) => {
    let failed = false;
    let complete = false;
    let kill: NodeJS.Timeout | undefined;
    const tools = new Set<string>();
    const terminate = (name: NodeJS.Signals) => {
      if (child.pid)
        try {
          process.kill(-child.pid, name);
        } catch {
          /* Group already exited. */
        }
    };

    function stop() {
      if (kill) return;
      failed = true;
      terminate('SIGTERM');
      kill = setTimeout(() => terminate('SIGKILL'), 5000).unref();
    }

    signal.addEventListener('abort', stop, { once: true });
    const lines = createInterface({ input: child.stdout });
    lines.on('error', stop);
    lines.on('line', (line) => {
      if (!line.trim()) return;
      try {
        const { type, part } = JSON.parse(line);
        if (type === 'error') failed = true;
        if (type === 'step_start') complete = false;
        if (type === 'step_finish') complete = part?.reason === 'stop';
        if (
          type === 'tool_use' &&
          part?.state?.status === 'completed' &&
          loggedTools.has(part.tool)
        ) {
          tools.add(part.tool);
          if (part.tool === 'shell')
            onTool(
              part.tool,
              part.state.input?.command,
              part.state.metadata?.metadata?.exit,
            );
          else onTool(part.tool);
        }
      } catch {
        failed = true;
      }
    });
    child.once('error', () => {
      failed = true;
    });
    child.once('close', (code) => {
      signal.removeEventListener('abort', stop);
      clearTimeout(kill);
      if (
        !failed &&
        !signal.aborted &&
        code === 0 &&
        complete &&
        tools.has('octagon_get_identity') &&
        tools.has('octagon_check_messages') &&
        tools.has('octagon_acknowledge_messages')
      )
        resolve();
      else reject(new Error('OpenCode turn incomplete'));
    });
  });
}

export function createOpenCodeRuntime(
  runtime: OpenCode,
  options: Options,
): AgentRuntime {
  return {
    interruptible: true,
    async start(prompt, shutdown) {
      checkOpenCode(runtime, options.mcpUrl, options.tokenEnv);
      const original = new Set(options.pending());
      const signal = AbortSignal.any([shutdown, AbortSignal.timeout(1800000)]);
      const turn = new OpenCodeTurn(options.actor, !!runtime.workspace);
      options.turns.set(options.actor, turn);
      try {
        await runOpenCode(
          openCodeLaunch(runtime, options, prompt),
          signal,
          (tool, command, exit) => {
            if (command !== undefined && exit !== undefined)
              turn.shell(command, exit);
            options.log?.('opencode_' + tool, options.actor);
          },
        );
        if (options.pending().some((id) => original.has(id)))
          throw new Error('OpenCode left a dispatch receipt unacknowledged');
      } finally {
        options.turns.delete(options.actor);
      }
    },
  };
}
