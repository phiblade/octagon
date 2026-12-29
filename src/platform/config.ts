import { dirname, isAbsolute, resolve } from 'node:path';
import { isIP } from 'node:net';
import { z } from 'zod';
import { teamSchemas, validateProjects } from './team-templates';
import { PlatformConfig } from './types';

const id = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,62}$/)
  .refine((name) => !['constructor', 'prototype'].includes(name));

export { id as aliasSchema };

export const cloudSessions = {
  claude_cloud: z.string().regex(/^(?:session|cse)_[a-zA-Z0-9]{10,80}$/),
  codex_cloud: z
    .string()
    .regex(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/),
};

const label = z.string().trim().min(1).max(150);
const envName = z.string().regex(/^[A-Z][A-Z0-9_]*$/);
const members = z.array(id).refine((xs) => new Set(xs).size === xs.length);
const grant = z.strictObject({
  scope: z.enum(['team', 'global']),
  to: z.array(z.union([z.literal('*'), id])).min(1),
});
const grants = z.array(grant).default([]);
const role = z.strictObject({
  instructions: z.string().max(32000).default(''),
  message: grants,
  wake: grants,
  steer: grants,
  command: grants,
  admin: grants,
});
const runtime = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('manual') }),
  z.strictObject({
    type: z.literal('opencode'),
    model: label.regex(/^ollama\/[^\s]+$/),
    reasoning: z.boolean().optional(),
    directory: z.string().min(1),
    workspace: z.string().min(1).optional(),
    command: z
      .string()
      .refine(isAbsolute)
      .default('/opt/homebrew/bin/opencode'),
  }),
  z.strictObject({
    type: z.literal('claude_cloud'),
    session_id: cloudSessions.claude_cloud,
    token_sha256: z.string().regex(/^[0-9a-f]{64}$/),
    command: z.string().min(1).default('claude'),
  }),
  z.strictObject({
    type: z.literal('codex_cloud'),
    session_id: cloudSessions.codex_cloud,
    token_sha256: z.string().regex(/^[0-9a-f]{64}$/),
    command: z.string().min(1).default('codex'),
    steer_command: z.string().refine(isAbsolute).optional(),
  }),
  z.strictObject({
    type: z.literal('openai'),
    model: label,
    api_key_env: envName,
  }),
  z.strictObject({
    type: z.literal('anthropic'),
    model: label,
    api_key_env: envName,
    max_tokens: z.int().positive().optional(),
  }),
  z.strictObject({
    type: z.literal('kindroid'),
    kin_id: label,
    webhook_url_env: envName,
    webhook_secret_env: envName,
  }),
  z.strictObject({
    type: z.literal('webhook'),
    url_env: envName,
    secret_env: envName,
    steer: z.boolean().default(false),
  }),
  z.strictObject({
    type: z.literal('claude_code'),
    model: label.optional(),
    workspace: z.string().min(1),
    command: z.string().min(1).default('claude'),
  }),
  z.strictObject({
    type: z.literal('codex'),
    model: label,
    workspace: z.string().min(1),
    command: z.string().min(1).default('codex'),
  }),
]);
const participant = z.strictObject({
  name: label,
  role: id,
  kind: z.enum(['agent', 'human']).default('agent'),
  block: members.default([]),
  token_env: envName,
  runtime: runtime.default({ type: 'manual' }),
});
const snowflake = z
  .string()
  .regex(/^[1-9]\d{0,19}$/)
  .refine((value) => value.length < 20 || value <= '18446744073709551615');
const discord = z.strictObject({
  token_env: envName,
  poll_seconds: z.int().min(1).max(3600).default(5),
});
const discordRoom = z.strictObject({
  type: z.literal('discord'),
  guild_id: snowflake,
  channel_id: snowflake,
  targets: z.record(id, snowflake).default({}),
  relay_targets: members.default([]),
  allow_bare_aliases: z.boolean().default(false),
  roles: z.record(snowflake, id).default({}),
  identities: z.record(snowflake, id).default({}),
  everyone: z.boolean().default(false),
  here: z.boolean().default(false),
});
const channel = z.strictObject({
  name: label,
  visibility: z.enum(['public', 'private']).optional(),
  members: members.default([]),
  teams: members.default([]),
  mentions: z.boolean().default(false),
  command_prefix: z
    .string()
    .regex(/^!(?:[a-z][a-z0-9_-]{0,31})?$/)
    .optional(),
  transport: discordRoom.optional(),
});
const hostname = z
  .string()
  .toLowerCase()
  .refine((name) => {
    if (name === '[::1]') return true;
    return (
      name.length <= 253 &&
      name
        .split('.')
        .every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))
    );
  });
const server = z.strictObject({
  host: z
    .string()
    .refine((host) => isIP(host) !== 0)
    .default('127.0.0.1'),
  port: z.number().int().min(1).max(65535).default(4318),
  allowed_hosts: z.array(hostname).min(1).optional(),
  public_url: z.string().optional(),
});
const defaultDatabase = 'data/platform.sqlite';

export function databasePath() {
  return resolve(process.env.OCTAGON_DB ?? defaultDatabase);
}

const schema = z.strictObject({
  version: z.literal(8),
  database_path: z.string().min(1).default(defaultDatabase),
  server: server.optional(),
  discord: discord.optional(),
  roles: z.record(id, role),
  participants: z.record(id, participant),
  teams: z.record(id, members).default({}),
  channels: z.record(id, channel).default({}),
  ...teamSchemas(id),
});

export function localEndpoint(host: string) {
  if (host === '127.0.0.1' || host === '0.0.0.0') return '127.0.0.1';
  if (host === '::' || host === '::1') return '[::1]';
  return undefined;
}

export function parsePlatformConfig(
  value: unknown,
  path: string,
): PlatformConfig {
  return compilePlatformConfig(value, dirname(resolve(path))).config;
}

/** Retain team references and explicit members separately from the runtime audience. */
export function compilePlatformConfig(
  value: unknown,
  directory: string,
  database?: string,
) {
  // Version 8 stored "rooms" before the terminology change. Normalize on read
  // so the next edit saves one canonical key, including for YAML imports.
  if (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    'rooms' in value
  ) {
    if ('channels' in value) throw new Error('Use channels or rooms, not both');
    const { rooms, ...rest } = value;
    value = { ...rest, channels: rooms };
  }
  const result = schema.safeParse(value);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new Error(
      `Invalid platform configuration at ${issue.path.join('.') || 'root'} (${issue.code})`,
    );
  }
  const { participants, roles, channels, teams, database_path } = result.data;
  const settings = result.data.server ?? server.parse({});
  const existing = (table: object, key: string, field: string) => {
    if (!Object.prototype.hasOwnProperty.call(table, key))
      throw new Error(`Unknown reference in ${field}`);
  };
  if (!Object.keys(participants).length)
    throw new Error('Configure at least one participant');
  const allowed_hosts = settings.allowed_hosts ?? [
    '127.0.0.1',
    'localhost',
    '[::1]',
  ];
  if (!['127.0.0.1', '::1'].includes(settings.host) && !settings.allowed_hosts)
    throw new Error('Set server.allowed_hosts for non-loopback binding');
  let public_url: string | undefined;
  if (settings.public_url !== undefined) {
    const url = URL.parse(settings.public_url);
    if (
      !url ||
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      url.hash ||
      !allowed_hosts.includes(url.hostname)
    )
      throw new Error(
        'server.public_url must be an HTTPS origin listed in server.allowed_hosts',
      );
    public_url = url.origin;
  }
  for (const [name, permissions] of Object.entries(roles)) {
    for (const operation of [
      'message',
      'wake',
      'steer',
      'command',
      'admin',
    ] as const)
      for (const rule of permissions[operation])
        for (const target of rule.to)
          if (target !== '*')
            existing(roles, target, `roles.${name}.${operation}`);
  }
  const kinIds = new Set<string>();
  const pairedSessions = new Set<string>();
  const cloudDigests = new Set<string>();
  for (const [alias, person] of Object.entries(participants)) {
    existing(roles, person.role, `participants.${alias}.role`);
    for (const peer of person.block)
      existing(participants, peer, `participants.${alias}.block`);
    const provider = person.runtime;
    if (provider.type === 'opencode') {
      if (
        localEndpoint(settings.host) !== '127.0.0.1' ||
        !allowed_hosts.includes('127.0.0.1')
      )
        throw new Error(
          'OpenCode requires the IPv4 loopback endpoint in allowed_hosts',
        );
      provider.directory = resolve(directory, provider.directory);
      if (provider.workspace)
        provider.workspace = resolve(directory, provider.workspace);
    }
    if (person.kind === 'human' && provider.type !== 'manual')
      throw new Error('Human participants must use manual tool access');
    if (
      (provider.type === 'openai' || provider.type === 'anthropic') &&
      !public_url
    )
      throw new Error('Remote model connectors require server.public_url');
    if (provider.type === 'codex_cloud' || provider.type === 'claude_cloud') {
      if (
        pairedSessions.has(provider.session_id) ||
        cloudDigests.has(provider.token_sha256)
      )
        throw new Error(
          'Cloud sessions and credentials must be unique per participant',
        );
      pairedSessions.add(provider.session_id);
      cloudDigests.add(provider.token_sha256);
    }
    if (provider.type === 'kindroid') {
      if (kinIds.has(provider.kin_id)) throw new Error('Duplicate Kin ID');
      kinIds.add(provider.kin_id);
    }
    if (provider.type === 'codex' || provider.type === 'claude_code') {
      provider.workspace = resolve(directory, provider.workspace);
      const local = localEndpoint(settings.host);
      if (!public_url && (!local || !allowed_hosts.includes(local)))
        throw new Error(
          'Local agents require a loopback endpoint in allowed_hosts or a public_url',
        );
    }
  }
  for (const [name, ids] of Object.entries(teams))
    for (const member of ids) existing(participants, member, `teams.${name}`);
  const expanded: PlatformConfig['channels'] = {};
  const discordChannels = new Set<string>();
  for (const [alias, { teams: groups, ...entry }] of Object.entries(channels)) {
    for (const member of entry.members)
      existing(participants, member, `channels.${alias}.members`);
    for (const team of groups) existing(teams, team, `channels.${alias}.teams`);
    const audience = [
      ...new Set([...entry.members, ...groups.flatMap((team) => teams[team])]),
    ];
    if (!audience.length) throw new Error(`Channel ${alias} has no members`);
    const { transport } = entry;
    if (transport) {
      if (entry.command_prefix && transport.allow_bare_aliases)
        throw new Error(
          `Disable bare aliases before enabling commands in channels.${alias}`,
        );
      if (!result.data.discord)
        throw new Error(`Channel ${alias} requires discord.token_env`);
      if (discordChannels.has(transport.channel_id))
        throw new Error('A Discord channel can only back one Octagon channel');
      discordChannels.add(transport.channel_id);
      const targets = new Set<string>();
      for (const [member, external] of Object.entries(transport.targets)) {
        if (!audience.includes(member) || targets.has(external))
          throw new Error(
            `Invalid or duplicate target in channels.${alias}.transport.targets`,
          );
        targets.add(external);
      }
      const linked = new Set<string>();
      for (const [external, member] of Object.entries(transport.identities)) {
        if (
          !audience.includes(member) ||
          linked.has(member) ||
          transport.roles[external] ||
          ((targets.has(external) || transport.targets[member]) &&
            transport.targets[member] !== external)
        )
          throw new Error(
            `Invalid, duplicate or conflicting identity in channels.${alias}.transport.identities`,
          );
        linked.add(member);
      }
      for (const target of transport.relay_targets)
        if (
          !audience.includes(target) ||
          participants[target].kind !== 'agent' ||
          ['here', 'everyone'].includes(target)
        )
          throw new Error(
            `Invalid relay target in channels.${alias}.transport.relay_targets`,
          );
      for (const role of Object.values(transport.roles))
        existing(roles, role, `channels.${alias}.transport.roles`);
    }
    expanded[alias] = {
      ...entry,
      members: audience,
      visibility: entry.visibility ?? (transport ? 'public' : 'private'),
    };
  }
  if (
    discordChannels.size &&
    Object.keys(participants).some((alias) => alias.startsWith('guest_'))
  )
    throw new Error(
      'The guest_ prefix is reserved for external channel authors',
    );
  const config: PlatformConfig = {
    version: 8,
    database_path: database ?? resolve(directory, database_path),
    server: { ...settings, allowed_hosts, public_url },
    discord: discordChannels.size ? result.data.discord : undefined,
    participants,
    roles,
    teams,
    projects: result.data.projects,
    channels: expanded,
  };
  validateProjects(config, channels);
  const document = {
    version: result.data.version,
    server: settings,
    discord: result.data.discord,
    participants,
    roles,
    teams,
    channels,
    projects: result.data.projects,
    team_templates: result.data.team_templates,
    name_pools: result.data.name_pools,
  };
  return { config, document };
}

/** Resolve secrets separately so neither YAML nor SQLite needs raw credentials. */
export function participantTokens(
  config: PlatformConfig,
  env: NodeJS.ProcessEnv,
) {
  const tokens = new Map<string, string>();
  const seen = new Set<string>();
  const credentials = new Set<string>();

  function read(key: string) {
    const value = env[key];
    if (!value?.trim() || /[\0\r\n]/.test(value))
      throw new Error(`Missing or invalid environment variable ${key}`);
    return value;
  }

  if (config.discord) {
    const token = read(config.discord.token_env);
    if (/\s/.test(token))
      throw new Error(`Invalid Discord token in ${config.discord.token_env}`);
    credentials.add(token);
  }
  for (const [actor, person] of Object.entries(config.participants)) {
    const token = read(person.token_env);
    if (!/^[A-Za-z0-9._~+/-]{24,512}={0,2}$/.test(token))
      throw new Error(
        `Use a random bearer token of at least 24 characters in ${person.token_env}`,
      );
    if (seen.has(token)) throw new Error('Participant tokens must be distinct');
    tokens.set(actor, token);
    seen.add(token);
    const provider = person.runtime;
    if (provider.type === 'openai' || provider.type === 'anthropic')
      credentials.add(read(provider.api_key_env));
    if (provider.type === 'webhook') {
      const url = URL.parse(read(provider.url_env));
      const local =
        url?.protocol === 'http:' &&
        ['127.0.0.1', '[::1]'].includes(url.hostname);
      if (
        !url ||
        url.username ||
        url.password ||
        url.hash ||
        (!local && url.protocol !== 'https:')
      )
        throw new Error(
          'A harness webhook requires HTTPS or a loopback HTTP URL',
        );
      credentials.add(read(provider.secret_env));
    }
  }
  if ([...seen].some((token) => credentials.has(token)))
    throw new Error('Do not reuse provider credentials as Octagon tokens');
  return tokens;
}
