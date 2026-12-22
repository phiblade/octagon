import { parseDocument } from 'yaml';
import { isRoleId, RoleId } from './roles';

export type ProviderType = 'kindroid' | 'openai' | 'openai-plan';

export type AgentType =
  'kindroid' | 'gpt' | 'gpt-api' | 'gpt-plan-local' | 'gpt-plan-cloud';

export type AgentEffort =
  'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export type AgentSandbox = 'workspace-write' | 'danger-full-access';

export interface ProviderAccountConfig {
  provider: ProviderType;
  api_key_env?: string;
  /** OpenAI-compatible API root. Kindroid uses its fixed native endpoint. */
  base_url?: string;
  /** Executable used for a ChatGPT-plan Codex app-server account. */
  codex_command?: string;
}

export interface SecretConfig {
  /** Local environment variable containing the write-only secret value. */
  value_env: string;
  /** Environment variable exposed to the remote agent harness. */
  expose_as: string;
  /** Exact HTTPS hosts where a provider proxy may substitute the secret. */
  allowed_hosts: string[];
}

export interface AgentTargetConfig {
  /** Runtime/harness selected behind the provider account. */
  type: AgentType;
  /** Provider-native target: a Kindroid ID or OpenAI model name. */
  id: string;
  /** Provider-neutral reasoning effort; unsupported providers may ignore it. */
  effort?: AgentEffort;
  /** Local Codex filesystem/network authority. */
  sandbox?: AgentSandbox;
  /** Request the Codex Fast service tier for a local thread. */
  fast?: boolean;
  /** Optional durable OpenAI Conversations API conversation identifier. */
  conversation_id?: string;
  /** Optional durable OpenAI Agents API session identifier. */
  session_id?: string;
  /** Optional durable Codex app-server thread identifier. */
  thread_id?: string;
  /** Working directory for a locally hosted Codex app-server thread. */
  workspace?: string;
  /** Published Codex Cloud environment ID or unambiguous label. */
  environment?: string;
  /** Git ref used to start each Codex Cloud task. */
  branch?: string;
  /** Best-of-N attempts requested for each Codex Cloud task. */
  attempts?: number;
  /** Delay between Codex Cloud task status checks. */
  poll_seconds?: number;
}

export interface RoomConfig {
  protocol: 'discord';
  server_id: string;
  room_id: string;
  agent_whitelist?: string[];
  agent_blacklist?: string[];
}

export interface AgentConfig {
  /** Bundled working-role template applied to instruction-capable providers. */
  role: RoleId;
  dm_whitelist?: string[];
  dm_blacklist?: string[];
  /** Explicit outbound destinations using @user and #room notation. */
  allowed: string[];
  agent: AgentTargetConfig;
  account: string;
  discord_bot_id: string;
  discord_bot_token_env: string;
  secrets: string[];
}

export interface OctagonConfig {
  version: 7;
  database_path: string;
  dm_delay_seconds: number;
  accounts: Record<string, ProviderAccountConfig>;
  secrets: Record<string, SecretConfig>;
  rooms: Record<string, RoomConfig>;
  agents: Record<string, AgentConfig>;
  runtime: {
    provider_timeout_ms: number;
    discord_ready_timeout_ms: number;
    shutdown_timeout_ms: number;
  };
  delivery: {
    max_chars: number;
    retry_base_ms: number;
    retry_max_ms: number;
    max_reconcile_checks: number;
  };
}

type MapValue = Record<string, unknown>;

function object(value: unknown, path: string, keys?: string[]): MapValue {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(`${path} must be a mapping`);
  const result = value as MapValue;
  if (keys) {
    const unknown = Object.keys(result).find((key) => !keys.includes(key));
    if (unknown) throw new Error(`${path}.${unknown} is not supported`);
  }
  return result;
}

function string(value: unknown, path: string): string {
  if (typeof value !== 'string' || !value.trim())
    throw new Error(`${path} must be a nonempty string`);
  return value;
}

function number(value: unknown, path: string, min = 0, max = 86400): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < min ||
    value > max
  )
    throw new Error(`${path} must be a finite number from ${min} to ${max}`);
  return value;
}

function integer(
  value: unknown,
  path: string,
  min: number,
  max: number,
): number {
  const result = number(value, path, min, max);
  if (!Number.isSafeInteger(result))
    throw new Error(`${path} must be an integer`);
  return result;
}

function id(value: unknown, path: string): string {
  const result = string(value, path);
  if (!/^[1-9]\d{0,19}$/.test(result))
    throw new Error(`${path} must be a quoted numeric Discord ID`);
  return result;
}

function alias(value: string): void {
  if (
    !/^[a-z][a-z0-9_]*$/.test(value) ||
    ['constructor', 'prototype'].includes(value)
  )
    throw new Error('Configuration aliases must be lowercase identifiers');
}

function destination(value: unknown, path: string): string {
  const result = string(value, path);
  if (!/^[@#](?:[a-z][a-z0-9_]*|[1-9]\d{0,19})$/.test(result))
    throw new Error(
      `${path} must be @agent, @Discord-user-ID, #room, or #Discord-room-ID`,
    );
  return result;
}

function envName(value: unknown, path: string): string {
  const result = string(value, path);
  if (!/^[A-Z][A-Z0-9_]*$/.test(result))
    throw new Error(`${path} must name an environment variable`);
  return result;
}

function secretHost(value: unknown, path: string): string {
  const result = string(value, path);
  if (
    result !== result.toLowerCase() ||
    result.length > 253 ||
    !/^[a-z0-9.-]+$/.test(result) ||
    result.startsWith('.') ||
    result.endsWith('.') ||
    result.includes('..') ||
    result
      .split('.')
      .some((part) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))
  )
    throw new Error(`${path} must be an exact lowercase hostname`);
  return result;
}

function providerBaseUrl(value: unknown): string {
  const raw = string(value, 'base_url');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('base_url must be an absolute HTTP URL');
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error(
      'base_url must be an absolute HTTP URL without credentials',
    );
  return url.toString().replace(/\/$/, '');
}

export function parseConfig(source: string): OctagonConfig {
  return validateConfig(readConfigDocument(source));
}

export function readConfigDocument(source: string): unknown {
  const doc = parseDocument(source, { uniqueKeys: true });
  // Do not include YAML snippets in diagnostics: a mistaken config may contain secrets.
  if (doc.errors.length || doc.warnings.length)
    throw new Error('Invalid Octagon YAML');
  let value: unknown;
  try {
    value = doc.toJS({ maxAliasCount: 0 });
  } catch {
    throw new Error('YAML aliases are not supported');
  }
  return value;
}

export function validateConfig(value: unknown): OctagonConfig {
  const root = object(value, 'config', [
    'version',
    'database_path',
    'dm_delay_seconds',
    'accounts',
    'secrets',
    'rooms',
    'agents',
    'delivery',
    'runtime',
  ]);
  if (root.version !== 7)
    throw new Error(
      `Unsupported Octagon configuration version ${String(root.version)}; expected 7`,
    );
  const accounts: Record<string, ProviderAccountConfig> = Object.fromEntries(
    Object.entries(object(root.accounts, 'accounts')).map(([key, value]) => {
      alias(key);
      const row = object(value, `accounts.${key}`, [
        'provider',
        'api_key_env',
        'base_url',
        'codex_command',
      ]);
      const provider = row.provider ?? 'kindroid';
      if (
        provider !== 'kindroid' &&
        provider !== 'openai' &&
        provider !== 'openai-plan'
      )
        throw new Error(`accounts.${key}.provider is unknown`);
      if (provider !== 'openai' && row.base_url !== undefined)
        throw new Error('base_url is only supported by OpenAI API accounts');
      if (provider !== 'openai-plan' && row.codex_command !== undefined)
        throw new Error(
          'codex_command is only supported by OpenAI plan accounts',
        );
      if (provider === 'openai-plan' && row.api_key_env !== undefined)
        throw new Error('OpenAI plan accounts do not use api_key_env');
      if (provider !== 'openai-plan' && row.api_key_env === undefined)
        throw new Error(`accounts.${key}.api_key_env is required`);
      return [
        key,
        {
          provider,
          ...(row.api_key_env === undefined
            ? {}
            : {
                api_key_env: envName(
                  row.api_key_env,
                  `accounts.${key}.api_key_env`,
                ),
              }),
          ...(row.base_url === undefined
            ? {}
            : { base_url: providerBaseUrl(row.base_url) }),
          ...(row.codex_command === undefined
            ? {}
            : {
                codex_command: string(
                  row.codex_command,
                  `accounts.${key}.codex_command`,
                ),
              }),
        },
      ];
    }),
  );
  const secrets: Record<string, SecretConfig> = Object.fromEntries(
    Object.entries(object(root.secrets ?? {}, 'secrets')).map(
      ([key, value]) => {
        alias(key);
        const row = object(value, `secrets.${key}`, [
          'value_env',
          'expose_as',
          'allowed_hosts',
        ]);
        const exposeAs = envName(row.expose_as, `secrets.${key}.expose_as`);
        if (
          exposeAs === 'PATH' ||
          exposeAs === 'OPENAI_API_KEY' ||
          exposeAs.startsWith('CODEX_')
        )
          throw new Error(`secrets.${key}.expose_as is reserved`);
        if (!Array.isArray(row.allowed_hosts))
          throw new Error(`secrets.${key}.allowed_hosts must be a list`);
        const allowedHosts = row.allowed_hosts.map((host) =>
          secretHost(host, `secrets.${key}.allowed_hosts`),
        );
        if (!allowedHosts.length || allowedHosts.length > 16)
          throw new Error(
            `secrets.${key}.allowed_hosts must contain from 1 to 16 hosts`,
          );
        if (new Set(allowedHosts).size !== allowedHosts.length)
          throw new Error(`secrets.${key}.allowed_hosts contains duplicates`);
        return [
          key,
          {
            value_env: envName(row.value_env, `secrets.${key}.value_env`),
            expose_as: exposeAs,
            allowed_hosts: allowedHosts,
          },
        ];
      },
    ),
  );
  const rooms: Record<string, RoomConfig> = Object.fromEntries(
    Object.entries(object(root.rooms ?? {}, 'rooms')).map(([key, value]) => {
      alias(key);
      const row = object(value, `rooms.${key}`, [
        'protocol',
        'server_id',
        'room_id',
        'agent_whitelist',
        'agent_blacklist',
      ]);
      if (row.protocol !== 'discord')
        throw new Error(`rooms.${key}.protocol must be discord`);
      if (
        row.agent_whitelist === undefined &&
        row.agent_blacklist === undefined
      )
        throw new Error(
          `rooms.${key} must define agent_whitelist, agent_blacklist, or both`,
        );
      const policy = Object.fromEntries(
        (['agent_whitelist', 'agent_blacklist'] as const).flatMap((field) => {
          const raw = row[field];
          if (raw === undefined) return [];
          if (!Array.isArray(raw))
            throw new Error(`rooms.${key}.${field} must be a list`);
          const entries = raw.map((value) => {
            const result = string(value, `rooms.${key}.${field}`);
            alias(result);
            return result;
          });
          if (new Set(entries).size !== entries.length)
            throw new Error(`rooms.${key}.${field} contains duplicates`);
          return [[field, entries]];
        }),
      ) as Pick<RoomConfig, 'agent_whitelist' | 'agent_blacklist'>;
      return [
        key,
        {
          ...policy,
          protocol: 'discord' as const,
          server_id: id(row.server_id, `rooms.${key}.server_id`),
          room_id: id(row.room_id, `rooms.${key}.room_id`),
        },
      ];
    }),
  );
  const roomAddresses = Object.values(rooms).map(
    (room) => `${room.protocol}:${room.server_id}:${room.room_id}`,
  );
  if (new Set(roomAddresses).size !== roomAddresses.length)
    throw new Error('Duplicate room address');
  const agents: Record<string, AgentConfig> = Object.fromEntries(
    Object.entries(object(root.agents, 'agents')).map(([key, value]) => {
      alias(key);
      const row = object(value, `agents.${key}`, [
        'agent',
        'account',
        'role',
        'discord_bot_id',
        'discord_bot_token_env',
        'dm_whitelist',
        'dm_blacklist',
        'dm_users',
        'allowed',
        'allowed_recipients',
        'secrets',
      ]);
      if (row.allowed_recipients !== undefined)
        throw new Error(
          `agents.${key}.allowed_recipients was replaced by allowed`,
        );
      if (row.dm_users !== undefined)
        throw new Error(
          `agents.${key}.dm_users was replaced by dm_whitelist and dm_blacklist`,
        );
      const account = string(row.account, `agents.${key}.account`);
      if (!Object.prototype.hasOwnProperty.call(accounts, account))
        throw new Error(`agents.${key}.account is unknown`);
      const target = object(row.agent, `agents.${key}.agent`, [
        'type',
        'id',
        'effort',
        'sandbox',
        'fast',
        'conversation_id',
        'session_id',
        'thread_id',
        'workspace',
        'environment',
        'branch',
        'attempts',
        'poll_seconds',
      ]);
      const type = string(target.type, `agents.${key}.agent.type`);
      if (type === 'codex')
        throw new Error(
          `agents.${key}.agent.type codex was renamed to gpt-api; use a gpt-plan type for ChatGPT-plan billing`,
        );
      if (type === 'gpt-plan')
        throw new Error(
          `agents.${key}.agent.type gpt-plan was split into gpt-plan-local and gpt-plan-cloud`,
        );
      if (
        ![
          'kindroid',
          'gpt',
          'gpt-api',
          'gpt-plan-local',
          'gpt-plan-cloud',
        ].includes(type)
      )
        throw new Error(`agents.${key}.agent.type is unknown`);
      if (
        (accounts[account].provider === 'kindroid' && type !== 'kindroid') ||
        (accounts[account].provider === 'openai' &&
          !['gpt', 'gpt-api'].includes(type)) ||
        (accounts[account].provider === 'openai-plan' &&
          !['gpt-plan-local', 'gpt-plan-cloud'].includes(type))
      )
        throw new Error(
          `agents.${key}.agent.type does not match its provider account`,
        );
      const effort = target.effort;
      if (
        effort !== undefined &&
        !['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(
          effort as string,
        )
      )
        throw new Error(`agents.${key}.agent.effort is unknown`);
      const sandbox = target.sandbox;
      if (
        sandbox !== undefined &&
        (type !== 'gpt-plan-local' ||
          !['workspace-write', 'danger-full-access'].includes(
            sandbox as string,
          ))
      )
        throw new Error(
          `agents.${key}.agent.sandbox requires a gpt-plan-local sandbox mode`,
        );
      const fast = target.fast;
      if (
        fast !== undefined &&
        (type !== 'gpt-plan-local' || typeof fast !== 'boolean')
      )
        throw new Error(
          `agents.${key}.agent.fast must be a boolean for gpt-plan-local`,
        );
      if (!isRoleId(row.role)) throw new Error(`agents.${key}.role is unknown`);
      const conversationId = target.conversation_id;
      if (
        conversationId !== undefined &&
        (type !== 'gpt' ||
          typeof conversationId !== 'string' ||
          !/^conv_[A-Za-z0-9_-]+$/.test(conversationId))
      )
        throw new Error(
          `agents.${key}.agent.conversation_id must be an OpenAI conversation ID`,
        );
      const sessionId = target.session_id;
      if (
        sessionId !== undefined &&
        (type !== 'gpt-api' ||
          typeof sessionId !== 'string' ||
          !/^[A-Za-z][A-Za-z0-9_-]+$/.test(sessionId))
      )
        throw new Error(
          `agents.${key}.agent.session_id must be an OpenAI agent session ID`,
        );
      const threadId = target.thread_id;
      if (
        threadId !== undefined &&
        (type !== 'gpt-plan-local' ||
          typeof threadId !== 'string' ||
          !/^[A-Za-z0-9][A-Za-z0-9_-]+$/.test(threadId))
      )
        throw new Error(
          `agents.${key}.agent.thread_id must be a Codex app-server thread ID`,
        );
      const workspace = target.workspace;
      if (
        workspace !== undefined &&
        (type !== 'gpt-plan-local' ||
          typeof workspace !== 'string' ||
          !workspace.trim())
      )
        throw new Error(
          `agents.${key}.agent.workspace requires a nonempty gpt-plan-local workspace`,
        );
      const environment = target.environment;
      const branch = target.branch;
      const attempts = target.attempts;
      const pollSeconds = target.poll_seconds;
      if (type === 'gpt-plan-cloud') {
        if (target.id !== undefined && target.id !== environment)
          throw new Error(
            `agents.${key}.agent.id is not supported by gpt-plan-cloud; configure environment instead`,
          );
        string(environment, `agents.${key}.agent.environment`);
        string(branch, `agents.${key}.agent.branch`);
      } else if (
        environment !== undefined ||
        branch !== undefined ||
        attempts !== undefined ||
        pollSeconds !== undefined
      )
        throw new Error(
          `agents.${key}.agent cloud settings require gpt-plan-cloud`,
        );
      const cloudAttempts =
        type === 'gpt-plan-cloud'
          ? integer(attempts ?? 1, `agents.${key}.agent.attempts`, 1, 4)
          : undefined;
      const cloudPollSeconds =
        type === 'gpt-plan-cloud'
          ? integer(
              pollSeconds ?? 15,
              `agents.${key}.agent.poll_seconds`,
              1,
              300,
            )
          : undefined;
      const rawAllowed = row.allowed ?? [];
      if (!Array.isArray(rawAllowed))
        throw new Error(`agents.${key}.allowed must be a list`);
      const allowed = rawAllowed.map((value) =>
        destination(value, `agents.${key}.allowed`),
      );
      if (new Set(allowed).size !== allowed.length)
        throw new Error(`agents.${key}.allowed contains duplicates`);
      const rawSecrets = row.secrets ?? [];
      if (!Array.isArray(rawSecrets))
        throw new Error(`agents.${key}.secrets must be a list`);
      const agentSecrets = rawSecrets.map((value) => {
        const secret = string(value, `agents.${key}.secrets`);
        alias(secret);
        if (!Object.prototype.hasOwnProperty.call(secrets, secret))
          throw new Error(`agents.${key}.secrets references an unknown secret`);
        return secret;
      });
      if (new Set(agentSecrets).size !== agentSecrets.length)
        throw new Error(`agents.${key}.secrets contains duplicates`);
      if (agentSecrets.length && !['gpt-api', 'gpt-plan-local'].includes(type))
        throw new Error(
          `agents.${key}.secrets requires a gpt-api or gpt-plan-local agent`,
        );
      const exposed = agentSecrets.map((secret) => secrets[secret].expose_as);
      if (new Set(exposed).size !== exposed.length)
        throw new Error(
          `agents.${key}.secrets expose duplicate environment variables`,
        );
      if (row.dm_whitelist === undefined && row.dm_blacklist === undefined)
        throw new Error(
          `agents.${key} must define dm_whitelist, dm_blacklist, or both`,
        );
      const dmPolicy = Object.fromEntries(
        (['dm_whitelist', 'dm_blacklist'] as const).flatMap((field) => {
          const raw = row[field];
          if (raw === undefined) return [];
          if (!Array.isArray(raw))
            throw new Error(`agents.${key}.${field} must be a list`);
          const users = raw.map((value) => id(value, `agents.${key}.${field}`));
          if (new Set(users).size !== users.length)
            throw new Error(`agents.${key}.${field} contains duplicate IDs`);
          return [[field, users]];
        }),
      ) as Pick<AgentConfig, 'dm_whitelist' | 'dm_blacklist'>;
      return [
        key,
        {
          ...dmPolicy,
          agent: {
            type: type as AgentType,
            id:
              type === 'gpt-plan-cloud'
                ? (environment as string)
                : string(target.id, `agents.${key}.agent.id`),
            ...(effort === undefined ? {} : { effort: effort as AgentEffort }),
            ...(sandbox === undefined
              ? {}
              : { sandbox: sandbox as AgentSandbox }),
            ...(fast === undefined ? {} : { fast }),
            ...(conversationId === undefined
              ? {}
              : { conversation_id: conversationId }),
            ...(sessionId === undefined ? {} : { session_id: sessionId }),
            ...(threadId === undefined ? {} : { thread_id: threadId }),
            ...(workspace === undefined ? {} : { workspace }),
            ...(type !== 'gpt-plan-cloud'
              ? {}
              : {
                  environment: environment as string,
                  branch: branch as string,
                  attempts: cloudAttempts,
                  poll_seconds: cloudPollSeconds,
                }),
          },
          account,
          role: row.role,
          discord_bot_id: id(
            row.discord_bot_id,
            `agents.${key}.discord_bot_id`,
          ),
          discord_bot_token_env: envName(
            row.discord_bot_token_env,
            `agents.${key}.discord_bot_token_env`,
          ),
          secrets: agentSecrets,
          allowed,
        },
      ];
    }),
  );
  const keys = Object.keys(agents);
  if (!keys.length) throw new Error('Configure at least one agent');
  for (const [id, agent] of Object.entries(agents))
    for (const target of agent.allowed) {
      const reference = target.slice(1);
      if (target === `@${id}`)
        throw new Error(`agents.${id}.allowed cannot include itself`);
      if (
        target.startsWith('@') &&
        !/^\d+$/.test(reference) &&
        !Object.prototype.hasOwnProperty.call(agents, reference)
      )
        throw new Error(
          `agents.${id}.allowed references an unknown agent ${target}`,
        );
      if (target.startsWith('#')) {
        const room =
          rooms[reference] ??
          Object.values(rooms).find(
            (candidate) => candidate.room_id === reference,
          );
        if (!room)
          throw new Error(
            `agents.${id}.allowed references an unknown room ${target}`,
          );
      }
    }
  for (const [name, room] of Object.entries(rooms)) {
    for (const field of ['agent_whitelist', 'agent_blacklist'] as const)
      for (const agent of room[field] ?? [])
        if (!Object.prototype.hasOwnProperty.call(agents, agent))
          throw new Error(`rooms.${name}.${field} references an unknown agent`);
    const participants = keys.filter(
      (agent) =>
        !room.agent_blacklist?.includes(agent) &&
        (room.agent_whitelist === undefined ||
          room.agent_whitelist.includes(agent)),
    );
    if (!participants.length)
      throw new Error(`rooms.${name} has no participating agents`);
  }
  if (
    new Set(Object.values(agents).map((agent) => agent.discord_bot_id)).size !==
    keys.length
  )
    throw new Error('Duplicate discord_bot_id');
  const exclusiveTargets = Object.values(agents)
    .filter((agent) => agent.agent.type === 'kindroid')
    .map((agent) => agent.agent.id);
  if (new Set(exclusiveTargets).size !== exclusiveTargets.length)
    throw new Error('Duplicate Kindroid agent ID');
  const conversations = Object.values(agents)
    .map((agent) => agent.agent.conversation_id)
    .filter((entry): entry is string => entry !== undefined);
  if (new Set(conversations).size !== conversations.length)
    throw new Error('Duplicate OpenAI conversation ID');
  const sessions = Object.values(agents)
    .map((agent) => agent.agent.session_id)
    .filter((entry): entry is string => entry !== undefined);
  if (new Set(sessions).size !== sessions.length)
    throw new Error('Duplicate OpenAI agent session ID');
  const threads = Object.values(agents)
    .map((agent) => agent.agent.thread_id)
    .filter((entry): entry is string => entry !== undefined);
  if (new Set(threads).size !== threads.length)
    throw new Error('Duplicate Codex app-server thread ID');
  const delivery = object(root.delivery ?? {}, 'delivery', [
    'max_chars',
    'retry_base_ms',
    'retry_max_ms',
    'max_reconcile_checks',
  ]);
  const retryBase = integer(
    delivery.retry_base_ms ?? 2000,
    'delivery.retry_base_ms',
    1,
    86400000,
  );
  const runtime = object(root.runtime ?? {}, 'runtime', [
    'provider_timeout_ms',
    'discord_ready_timeout_ms',
    'shutdown_timeout_ms',
  ]);
  return {
    version: 7,
    database_path: string(
      root.database_path ?? 'data/octagon.sqlite',
      'database_path',
    ),
    dm_delay_seconds: number(root.dm_delay_seconds ?? 2, 'dm_delay_seconds'),
    accounts,
    secrets,
    rooms,
    agents,
    runtime: {
      provider_timeout_ms: integer(
        runtime.provider_timeout_ms ?? 180000,
        'runtime.provider_timeout_ms',
        1000,
        900000,
      ),
      discord_ready_timeout_ms: integer(
        runtime.discord_ready_timeout_ms ?? 60000,
        'runtime.discord_ready_timeout_ms',
        1000,
        900000,
      ),
      shutdown_timeout_ms: integer(
        runtime.shutdown_timeout_ms ?? 30000,
        'runtime.shutdown_timeout_ms',
        1000,
        120000,
      ),
    },
    delivery: {
      max_chars: integer(
        delivery.max_chars ?? 4000,
        'delivery.max_chars',
        256,
        100000,
      ),
      retry_base_ms: retryBase,
      retry_max_ms: integer(
        delivery.retry_max_ms ?? 60000,
        'delivery.retry_max_ms',
        retryBase,
        86400000,
      ),
      max_reconcile_checks: integer(
        delivery.max_reconcile_checks ?? 5,
        'delivery.max_reconcile_checks',
        1,
        100,
      ),
    },
  };
}

/** Resolve only when checking/running live configuration. Never log the returned values. */
export function resolveCredentials(
  config: OctagonConfig,
  env: Record<string, string | undefined>,
) {
  const read = (key: string) => {
    const value = env[key];
    if (!value?.trim())
      throw new Error(`Missing credential environment variable ${key}`);
    return value;
  };
  const readSecret = (key: string) => {
    const value = read(key);
    if (/[\0\r\n]/.test(value))
      throw new Error(
        `Credential environment variable ${key} contains unsupported control characters`,
      );
    return value;
  };
  const resolved = Object.fromEntries(
    Object.entries(config.agents).map(([id, agent]) => {
      const account = config.accounts[agent.account];
      return [
        id,
        {
          provider: account.provider,
          providerApiKey: account.api_key_env ? read(account.api_key_env) : '',
          discordBotToken: read(agent.discord_bot_token_env),
          secrets: Object.fromEntries(
            agent.secrets.map((secret) => [
              secret,
              readSecret(config.secrets[secret].value_env),
            ]),
          ),
        },
      ];
    }),
  );
  const accountKeys = new Map<string, string>();
  const botTokens = new Set<string>();
  for (const [id, credentials] of Object.entries(resolved)) {
    const account = config.agents[id].account;
    if (credentials.providerApiKey) {
      const key = `${credentials.provider}\0${credentials.providerApiKey}`;
      const previous = accountKeys.get(key);
      if (previous !== undefined && previous !== account)
        throw new Error(
          'Agents sharing a provider API key must use the same account alias',
        );
      accountKeys.set(key, account);
    }
    if (botTokens.has(credentials.discordBotToken))
      throw new Error('Each agent must use a distinct Discord bot token');
    botTokens.add(credentials.discordBotToken);
  }
  return resolved;
}
