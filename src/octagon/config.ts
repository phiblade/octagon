import { parseDocument } from 'yaml';
import { Presentation, defaultPresentation } from '../native/presentation';

export const phases = ['initial', 'settlement', 'reflection'] as const;

export type Phase = (typeof phases)[number];

export interface Curve {
  base_seconds: number;
  max_discount_seconds: number;
  shape: number;
  fuzz_seconds: number;
}

export type ProviderType = 'kindroid' | 'openai';

export interface ProviderAccountConfig {
  provider: ProviderType;
  api_key_env: string;
  /** OpenAI-compatible API root. Kindroid uses its fixed native endpoint. */
  base_url?: string;
}

export interface AgentTargetConfig {
  /** Provider-native target: a Kindroid ID or OpenAI model name. */
  id: string;
  /** OpenAI Responses API instructions prepended to each turn. */
  instructions?: string;
  /** Optional durable OpenAI Conversations API conversation identifier. */
  conversation_id?: string;
}

export interface AgentConfig {
  channels?: string[];
  dm_users?: string[];
  role: 'host' | 'narrator' | 'participant';
  agent: AgentTargetConfig;
  account: string;
  discord_bot_id: string;
  discord_bot_token_env: string;
  proactive: {
    enabled: boolean;
    period_seconds: [number, number];
    event_pushback_seconds: number;
  };
}

/** @deprecated Use AgentConfig. */
export type KinConfig = AgentConfig;

export interface OctagonConfig {
  dm_delay_seconds?: number;
  version: 1;
  room: { discord_channel_id: string };
  database_path: string;
  accounts: Record<string, ProviderAccountConfig>;
  response: {
    queue: { initial_order: string[] };
    curves: Record<Phase, Curve>;
  };
  agents: Record<string, AgentConfig>;
  presentation: Presentation;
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
  if (keys && Object.keys(result).some((key) => !keys.includes(key)))
    throw new Error(`${path} contains an unknown setting`);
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

function boolean(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean')
    throw new Error(`${path} must be true or false`);
  return value;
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
    throw new Error('Roster/account aliases must be lowercase identifiers');
}

function envName(value: unknown, path: string): string {
  const result = string(value, path);
  if (!/^[A-Z][A-Z0-9_]*$/.test(result))
    throw new Error(`${path} must name an environment variable`);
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
  return validateConfig(value);
}

export function validateConfig(value: unknown): OctagonConfig {
  const root = object(value, 'config', [
    'version',
    'room',
    'database_path',
    'accounts',
    'response',
    'agents',
    'kins',
    'presentation',
    'delivery',
    'runtime',
    'dm_delay_seconds',
  ]);
  if (root.version !== 1)
    throw new Error('Unsupported Octagon configuration version');
  if (root.agents !== undefined && root.kins !== undefined)
    throw new Error('Configure agents, not both agents and legacy kins');
  const room = object(root.room, 'room', ['discord_channel_id']);
  const accounts: Record<string, ProviderAccountConfig> = Object.fromEntries(
    Object.entries(object(root.accounts, 'accounts')).map(([key, value]) => {
      alias(key);
      const row = object(value, 'account', [
        'provider',
        'api_key_env',
        'base_url',
      ]);
      const provider = row.provider ?? 'kindroid';
      if (provider !== 'kindroid' && provider !== 'openai')
        throw new Error('Unknown agent provider');
      if (provider === 'kindroid' && row.base_url !== undefined)
        throw new Error('base_url is only supported by OpenAI providers');
      return [
        key,
        {
          provider,
          api_key_env: envName(row.api_key_env, 'api_key_env'),
          ...(row.base_url === undefined
            ? {}
            : { base_url: providerBaseUrl(row.base_url) }),
        },
      ];
    }),
  );
  const agents: Record<string, AgentConfig> = Object.fromEntries(
    Object.entries(
      object(
        root.agents ?? root.kins,
        root.kins === undefined ? 'agents' : 'kins',
      ),
    ).map(([key, value]) => {
      alias(key);
      const row = object(value, 'agent registration', [
        'role',
        'agent',
        'kindroid_id',
        'account',
        'discord_bot_id',
        'discord_bot_token_env',
        'proactive',
        'channels',
        'dm_users',
      ]);
      if (
        typeof row.role !== 'string' ||
        !['host', 'narrator', 'participant'].includes(row.role)
      )
        throw new Error('Unknown agent role');
      const account = string(row.account, 'account');
      if (!Object.prototype.hasOwnProperty.call(accounts, account))
        throw new Error('Unknown agent account');
      const legacyId = row.kindroid_id;
      if (row.agent !== undefined && legacyId !== undefined)
        throw new Error('Configure agent or legacy kindroid_id, not both');
      if (legacyId !== undefined && accounts[account].provider !== 'kindroid')
        throw new Error('kindroid_id requires a Kindroid provider account');
      const target =
        row.agent === undefined
          ? { id: string(legacyId, 'kindroid_id') }
          : object(row.agent, 'agent', [
              'id',
              'instructions',
              'conversation_id',
            ]);
      const instructions = target.instructions;
      if (instructions !== undefined && typeof instructions !== 'string')
        throw new Error('agent.instructions must be a string');
      const conversationId = target.conversation_id;
      if (
        conversationId !== undefined &&
        (accounts[account].provider !== 'openai' ||
          typeof conversationId !== 'string' ||
          !/^conv_[A-Za-z0-9_-]+$/.test(conversationId))
      )
        throw new Error(
          'agent.conversation_id must be an OpenAI conversation ID',
        );
      const pro = object(row.proactive ?? {}, 'proactive', [
        'enabled',
        'period_seconds',
        'event_pushback_seconds',
      ]);
      const range = pro.period_seconds ?? [1800, 1800];
      if (!Array.isArray(range) || range.length !== 2)
        throw new Error('period_seconds must have two bounds');
      const low = number(range[0], 'period_seconds minimum', 0.001, 31536000);
      const high = number(range[1], 'period_seconds maximum', low, 31536000);
      const whitelist = (field: 'channels' | 'dm_users') => {
        if (row[field] === undefined) return {};
        if (!Array.isArray(row[field]))
          throw new Error(`${field} must be a list of numeric IDs`);
        const entries = (row[field] as unknown[]).map((v) => id(v, field));
        if (new Set(entries).size !== entries.length)
          throw new Error(`${field} contains duplicate IDs`);
        return { [field]: entries };
      };
      return [
        key,
        {
          ...whitelist('channels'),
          ...whitelist('dm_users'),
          role: row.role as AgentConfig['role'],
          agent: {
            id: string(target.id, 'agent.id'),
            ...(instructions === undefined ? {} : { instructions }),
            ...(conversationId === undefined
              ? {}
              : { conversation_id: conversationId }),
          },
          account,
          discord_bot_id: id(row.discord_bot_id, 'discord_bot_id'),
          discord_bot_token_env: envName(
            row.discord_bot_token_env,
            'discord_bot_token_env',
          ),
          proactive: {
            enabled: boolean(pro.enabled ?? false, 'proactive.enabled'),
            period_seconds: [low, high] as [number, number],
            event_pushback_seconds: number(
              pro.event_pushback_seconds ?? 30,
              'event_pushback_seconds',
            ),
          },
        },
      ];
    }),
  );
  const keys = Object.keys(agents);
  if (!keys.length) throw new Error('Configure at least one agent');
  if (
    new Set(Object.values(agents).map((agent) => agent.discord_bot_id)).size !==
    keys.length
  )
    throw new Error('Duplicate discord_bot_id');
  const exclusiveTargets = Object.values(agents)
    .filter((agent) => accounts[agent.account].provider === 'kindroid')
    .map((agent) => agent.agent.id);
  if (new Set(exclusiveTargets).size !== exclusiveTargets.length)
    throw new Error('Duplicate Kindroid agent ID');
  const conversations = Object.values(agents)
    .map((agent) => agent.agent.conversation_id)
    .filter((value): value is string => value !== undefined);
  if (new Set(conversations).size !== conversations.length)
    throw new Error('Duplicate OpenAI conversation ID');
  const response = object(root.response, 'response', ['queue', 'curves']);
  const queue = object(response.queue, 'queue', ['initial_order']);
  const order = queue.initial_order;
  if (
    !Array.isArray(order) ||
    new Set(order).size !== order.length ||
    order.some((key) => !keys.includes(key)) ||
    keys.some((key) => agents[key].role !== 'narrator' && !order.includes(key))
  )
    throw new Error(
      'initial_order must list every participating agent exactly once',
    );
  const rawCurves = object(response.curves, 'curves', [...phases]);
  const curves = Object.fromEntries(
    phases.map((phase) => {
      const row = object(rawCurves[phase], phase, [
        'base_seconds',
        'max_discount_seconds',
        'shape',
        'fuzz_seconds',
      ]);
      return [
        phase,
        {
          base_seconds: number(row.base_seconds, 'base_seconds'),
          max_discount_seconds: number(
            row.max_discount_seconds,
            'max_discount_seconds',
          ),
          shape: number(row.shape, 'shape', 0.001, 1000),
          fuzz_seconds: number(row.fuzz_seconds, 'fuzz_seconds'),
        },
      ];
    }),
  ) as Record<Phase, Curve>;
  const rawPresentation = object(
    root.presentation ?? {},
    'presentation',
    Object.keys(defaultPresentation),
  );
  const presentation = { ...defaultPresentation };
  for (const key of Object.keys(rawPresentation) as (keyof Presentation)[])
    presentation[key] = boolean(rawPresentation[key], `presentation.${key}`);
  const d = object(root.delivery ?? {}, 'delivery', [
    'max_chars',
    'retry_base_ms',
    'retry_max_ms',
    'max_reconcile_checks',
  ]);
  const base = integer(d.retry_base_ms ?? 2000, 'retry_base_ms', 1, 86400000);
  const runtime = object(root.runtime ?? {}, 'runtime', [
    'provider_timeout_ms',
    'kindroid_timeout_ms',
    'discord_ready_timeout_ms',
    'shutdown_timeout_ms',
  ]);
  return {
    dm_delay_seconds: number(root.dm_delay_seconds ?? 2, 'dm_delay_seconds'),
    version: 1,
    room: {
      discord_channel_id: id(room.discord_channel_id, 'discord_channel_id'),
    },
    database_path: string(
      root.database_path ?? 'data/octagon.sqlite',
      'database_path',
    ),
    accounts,
    agents,
    response: {
      // Accept older seeds containing narrators, but exclude them from ranking.
      queue: {
        initial_order: order.filter((key) => agents[key].role !== 'narrator'),
      },
      curves,
    },
    presentation,
    runtime: {
      provider_timeout_ms: integer(
        runtime.provider_timeout_ms ?? runtime.kindroid_timeout_ms ?? 180000,
        'provider_timeout_ms',
        1000,
        900000,
      ),
      discord_ready_timeout_ms: integer(
        runtime.discord_ready_timeout_ms ?? 60000,
        'discord_ready_timeout_ms',
        1000,
        900000,
      ),
      shutdown_timeout_ms: integer(
        runtime.shutdown_timeout_ms ?? 30000,
        'shutdown_timeout_ms',
        1000,
        120000,
      ),
    },
    delivery: {
      max_chars: integer(d.max_chars ?? 4000, 'max_chars', 256, 100000),
      retry_base_ms: base,
      retry_max_ms: integer(
        d.retry_max_ms ?? 60000,
        'retry_max_ms',
        base,
        86400000,
      ),
      max_reconcile_checks: integer(
        d.max_reconcile_checks ?? 5,
        'max_reconcile_checks',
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
  const resolved = Object.fromEntries(
    Object.entries(config.agents).map(([id, agent]) => [
      id,
      {
        provider: config.accounts[agent.account].provider,
        providerApiKey: read(config.accounts[agent.account].api_key_env),
        discordBotToken: read(agent.discord_bot_token_env),
      },
    ]),
  );
  const accountKeys = new Map<string, string>(),
    botTokens = new Set<string>();
  for (const [id, credentials] of Object.entries(resolved)) {
    const account = config.agents[id].account,
      key = `${credentials.provider}\0${credentials.providerApiKey}`,
      previous = accountKeys.get(key);
    if (previous !== undefined && previous !== account)
      throw new Error(
        'Agents sharing a provider API key must use the same account alias',
      );
    accountKeys.set(key, account);
    if (botTokens.has(credentials.discordBotToken))
      throw new Error('Each agent must use a distinct Discord bot token');
    botTokens.add(credentials.discordBotToken);
  }
  return resolved;
}
