import { dirname, resolve } from 'node:path';
import { isIP } from 'node:net';
import { z } from 'zod';
import { PlatformConfig } from './types';

const id = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,62}$/)
  .refine((name) => !['constructor', 'prototype'].includes(name));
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
});
const runtime = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('manual') }),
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
const room = z.strictObject({
  name: label,
  visibility: z.enum(['public', 'private']).default('private'),
  members: members.default([]),
  teams: members.default([]),
  mentions: z.boolean().default(false),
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
const schema = z.strictObject({
  version: z.literal(8),
  database_path: z.string().min(1).default('data/platform.sqlite'),
  server: server.optional(),
  roles: z.record(id, role),
  participants: z.record(id, participant),
  teams: z.record(id, members).default({}),
  rooms: z.record(id, room).default({}),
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
  const result = schema.safeParse(value);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new Error(
      `Invalid platform configuration at ${issue.path.join('.') || 'root'} (${issue.code})`,
    );
  }
  const { participants, roles, rooms, teams, database_path } = result.data;
  const settings = result.data.server ?? server.parse({});
  const directory = dirname(resolve(path));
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
    for (const operation of ['message', 'wake', 'steer'] as const)
      for (const rule of permissions[operation])
        for (const target of rule.to)
          if (target !== '*')
            existing(roles, target, `roles.${name}.${operation}`);
  }
  const kinIds = new Set<string>();
  for (const [alias, person] of Object.entries(participants)) {
    existing(roles, person.role, `participants.${alias}.role`);
    for (const peer of person.block)
      existing(participants, peer, `participants.${alias}.block`);
    const provider = person.runtime;
    if (person.kind === 'human' && provider.type !== 'manual')
      throw new Error('Human participants must use manual tool access');
    if (
      (provider.type === 'openai' || provider.type === 'anthropic') &&
      !public_url
    )
      throw new Error('Remote model connectors require server.public_url');
    if (provider.type === 'kindroid') {
      if (kinIds.has(provider.kin_id)) throw new Error('Duplicate Kin ID');
      kinIds.add(provider.kin_id);
    }
    if (provider.type === 'codex') {
      provider.workspace = resolve(directory, provider.workspace);
      const local = localEndpoint(settings.host);
      if (!public_url && (!local || !allowed_hosts.includes(local)))
        throw new Error(
          'Local Codex requires a loopback endpoint in allowed_hosts or a public_url',
        );
    }
  }
  for (const [name, ids] of Object.entries(teams))
    for (const member of ids) existing(participants, member, `teams.${name}`);
  const expanded: PlatformConfig['rooms'] = {};
  for (const [alias, { teams: groups, ...entry }] of Object.entries(rooms)) {
    for (const member of entry.members)
      existing(participants, member, `rooms.${alias}.members`);
    for (const team of groups) existing(teams, team, `rooms.${alias}.teams`);
    const audience = [
      ...new Set([...entry.members, ...groups.flatMap((team) => teams[team])]),
    ];
    if (!audience.length) throw new Error(`Room ${alias} has no members`);
    expanded[alias] = { ...entry, members: audience };
  }
  return {
    version: 8,
    database_path: resolve(directory, database_path),
    server: { ...settings, allowed_hosts, public_url },
    participants,
    roles,
    teams,
    rooms: expanded,
  };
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
