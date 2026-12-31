import type { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  openSync,
  writeFileSync,
} from 'node:fs';
import { aliasSchema } from './config';
import { allows, own } from './permissions';
import { identityState } from './rename';
import { editSettings, type readSettings } from './settings';
import { positions, type Position, type Project } from './team-templates';
import type { PlatformConfig } from './types';
import type { PlatformDatabase } from './database';

type Settings = ReturnType<typeof readSettings>['document'];

export interface TeamOptions {
  team: string;
  template: string;
  coordinator?: string;
  goal?: string;
  tracker?: string;
  developers?: number;
  overrides: Partial<Record<Position, string[]>>;
  preview?: boolean;
  repo?: string;
}

interface Assignment {
  id: string;
  position: Position;
  token_env: string;
}

const tokenName = (id: string) => 'OCTAGON_' + id.toUpperCase() + '_TOKEN';

function alias(value: string) {
  const id = value.replace(/^@/, '').toLowerCase();
  if (
    !aliasSchema.safeParse(id).success ||
    ['here', 'everyone'].includes(id) ||
    id.startsWith('guest_')
  )
    throw new Error('Invalid or reserved participant name');
  return id;
}

function allocate(
  settings: Settings,
  db: DatabaseSync,
  options: TeamOptions,
  project: Project,
  count: number,
  env: NodeJS.ProcessEnv,
) {
  const { hasHistory } = identityState(db);
  const used = new Set(Object.keys(settings.participants));
  const keys = new Set(
    Object.values(settings.participants).map((p) => p.token_env),
  );
  const available = (id: string) =>
    !used.has(id) &&
    !keys.has(tokenName(id)) &&
    env[tokenName(id)] === undefined &&
    !hasHistory(id);

  // Reserve all explicit names first, even overrides for later positions.
  const requested = new Map<Position, string[]>();
  for (const slot of positions) {
    const overrides = (options.overrides[slot] ?? []).map(alias);
    if (overrides.length && !project[slot])
      throw new Error(`Template ${project.template} has no ${slot}`);
    for (const id of overrides) {
      if (!available(id))
        throw new Error(
          `@${id} is already used or has saved credentials or history`,
        );
      used.add(id);
    }
    requested.set(slot, overrides);
  }
  const assignments: Assignment[] = [];
  for (const position of positions) {
    if (!project[position]) continue;
    const ids = requested.get(position)!;
    const needed = position === 'dev' ? count : 1;
    if (ids.length > needed)
      throw new Error('Too many --' + position + ' names');
    for (const word of settings.name_pools[position]) {
      if (ids.length === needed) break;
      const candidate = alias(word);
      if (available(candidate)) {
        used.add(candidate);
        ids.push(candidate);
      }
    }
    if (ids.length !== needed)
      throw new Error(
        `No unused ${position} names. Supply --${position} or extend name_pools.${position}`,
      );
    for (const id of ids)
      assignments.push({ id, position, token_env: tokenName(id) });
  }
  return assignments;
}

// A stock installation may only have the example engineer and reviewer.
// Existing role policies remain authoritative for all existing targets.
function installRoles(settings: Settings, project: Project) {
  const { roles, participants } = settings;
  const coordinator = participants[project.coordinator].role;
  const newlyDefined: string[] = [];
  const grant = (...targets: Position[]) => {
    const to = targets.flatMap((s) => project[s]?.role ?? []);
    return to.length ? [{ scope: 'team' as const, to }] : [];
  };
  const notify: Record<Position, Position[]> = {
    principal: ['dev', 'researcher'],
    architect: ['lead', 'researcher'],
    lead: ['architect', 'dev', 'researcher'],
    researcher: ['principal', 'architect', 'lead', 'dev'],
    dev: ['principal', 'lead', 'researcher'],
  };
  for (const slot of positions) {
    const role = project[slot]?.role;
    if (!role) continue;
    if (role === coordinator)
      throw new Error('Agent and coordinator roles must be distinct');
    if (own(roles, role)) continue;
    newlyDefined.push(role);
    roles[role] = {
      instructions: {
        principal:
          'You are the principal. You are both the architect and the lead.',
        architect: 'You are the architect.',
        lead: 'You are the lead.',
        researcher:
          'You are a researcher. Answer questions from peers even when they cannot assign you work.',
        dev: 'You are a developer.',
      }[slot],
      message: [{ scope: 'team', to: ['*'] }],
      wake: grant(...notify[slot]),
      steer: grant(...notify[slot]),
      command:
        slot === 'architect'
          ? grant('lead')
          : slot === 'lead' || slot === 'principal'
            ? grant('dev')
            : [],
      admin: [],
    };
  }
  // An older role cannot have named one that did not exist yet, so let it wake
  // the new teammates its position reports to.
  for (const slot of positions) {
    const role = project[slot]?.role;
    if (!role || newlyDefined.includes(role)) continue;
    for (const { scope, to } of grant(...notify[slot])) {
      const added = to.filter((id) => newlyDefined.includes(id));
      if (!added.length) continue;
      for (const permission of ['wake', 'steer'] as const)
        if (!roles[role][permission].some((g) => g.to.includes('*')))
          roles[role][permission].push({ scope, to: added });
    }
  }
  if (coordinator === 'coordinator' && newlyDefined.length) {
    for (const permission of ['message', 'wake', 'steer', 'command'] as const) {
      const rules = roles[coordinator][permission];
      if (!rules.some((g) => g.to.includes('*')))
        rules.push({ scope: 'team', to: newlyDefined });
    }
  }
  return newlyDefined;
}

function plan(
  settings: Settings,
  db: DatabaseSync,
  options: TeamOptions,
  env: NodeJS.ProcessEnv,
) {
  const { team, template, goal, tracker } = options;
  if (!aliasSchema.safeParse(team).success)
    throw new Error('Invalid team alias');
  if (
    own(settings.teams, team) ||
    own(settings.channels, team) ||
    db
      .prepare('SELECT 1 FROM messages WHERE conversation=? LIMIT 1')
      .get('#' + team)
  )
    throw new Error('Team or channel already exists or has saved history');
  const spec = own(settings.team_templates, template);
  if (!spec) throw new Error('Unknown team template');
  const { developers, ...defaults } = spec;
  const count =
    options.developers ??
    Math.max(developers, options.overrides.dev?.length ?? 0);
  if (!Number.isSafeInteger(count) || count < 0)
    throw new Error('Use --developers with a nonnegative integer');
  const humans = Object.keys(settings.participants).filter(
    (id) => settings.participants[id].kind === 'human',
  );
  const coordinators = humans.filter(
    (id) => settings.participants[id].role === 'coordinator',
  );
  const coordinator =
    options.coordinator !== undefined
      ? alias(options.coordinator)
      : coordinators.length === 1
        ? coordinators[0]
        : humans.length === 1
          ? humans[0]
          : undefined;
  if (!coordinator || !humans.includes(coordinator))
    throw new Error('Select a human coordinator with --coordinator NAME');
  const project = {
    ...structuredClone(defaults),
    template,
    coordinator,
    goal,
    tracker,
    repo: options.repo,
  };
  const assignments = allocate(settings, db, options, project, count, env);
  const roles = installRoles(settings, project);
  for (const { id, position, token_env } of assignments) {
    settings.participants[id] = {
      name: id[0].toUpperCase() + id.slice(1),
      kind: 'agent',
      role: project[position]!.role,
      token_env,
      runtime: { type: 'manual' },
      block: [],
    };
  }
  settings.projects[team] = project;
  settings.teams[team] = [coordinator, ...assignments.map((a) => a.id)];
  settings.channels[team] = {
    name: team,
    visibility: 'private',
    members: [],
    teams: [team],
    mentions: true,
    command_prefix: '!',
  };
  return { project, assignments, roles };
}

function checkHandoffs(
  config: PlatformConfig,
  { project, assignments }: ReturnType<typeof plan>,
) {
  const requireGrant = (
    from: string,
    to: string,
    action: 'message' | 'wake' | 'command',
  ) => {
    if (!allows(config, from, to, action))
      throw new Error(
        `Missing ${action} permission from @${from} to @${to}. Check roles.${config.participants[from].role}.${action}`,
      );
  };
  const find = (slot: Position) =>
    assignments.find((item) => item.position === slot)?.id;
  const architect = find('architect');
  const lead = (find('principal') ?? find('lead'))!;
  for (const { id, position } of assignments) {
    for (const action of ['message', 'wake', 'command'] as const)
      requireGrant(project.coordinator, id, action);
    requireGrant(id, project.coordinator, 'message');
    for (const peer of position === 'dev' ? [lead] : [architect, lead]) {
      if (!peer || peer === id) continue;
      requireGrant(peer, id, 'message');
      requireGrant(id, peer, 'message');
      requireGrant(peer, id, 'wake');
    }
    if (position === 'dev') {
      requireGrant(lead, id, 'command');
      requireGrant(id, lead, 'wake');
    }
  }
  if (architect) requireGrant(architect, lead, 'command');
}

export type TeamPlan = ReturnType<typeof plan>;

// Append only newly generated local secrets after validating the whole edit.
// Keep the descriptor until SQLite commits so a failed commit can undo the append.
export function createTeam(
  options: TeamOptions,
  envFile: string,
  live?: {
    storage: PlatformDatabase;
    env: NodeJS.ProcessEnv;
    reserve: (
      plan: TeamPlan,
      config: PlatformConfig,
      env: NodeJS.ProcessEnv,
    ) => void;
  },
) {
  let result: ReturnType<typeof plan>;
  const generated: NodeJS.ProcessEnv = {};
  let fd: number | undefined;
  let before: number | undefined;
  try {
    editSettings(
      (settings, db) => {
        result = plan(settings, db, options, live?.env ?? process.env);
      },
      {
        preview: options.preview,
        storage: live?.storage,
        validated(config) {
          checkHandoffs(config, result);
          if (options.preview) {
            live?.reserve(result, config, live.env);
            return;
          }
          const lines = result.assignments.map(({ token_env }) => {
            generated[token_env] = randomBytes(32).toString('base64url');
            return token_env + '=' + generated[token_env];
          });
          if (live) live.reserve(result, config, { ...live.env, ...generated });
          fd = openSync(
            envFile,
            constants.O_CREAT |
              constants.O_WRONLY |
              constants.O_APPEND |
              constants.O_NOFOLLOW,
            0o600,
          );
          const stat = fstatSync(fd);
          if (
            !stat.isFile() ||
            (process.platform !== 'win32' && stat.mode & 0o077)
          )
            throw new Error(
              'Use a private environment file with permissions 0600',
            );
          before = stat.size;
          writeFileSync(fd, '\n' + lines.join('\n') + '\n');
          fsyncSync(fd);
        },
      },
    );
    if (live) Object.assign(live.env, generated);
    return result!;
  } catch (error) {
    if (fd !== undefined && before !== undefined) ftruncateSync(fd, before);
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
