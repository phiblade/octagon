import { config as loadEnv } from 'dotenv';
import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { databasePath } from './config';
import {
  operatorRequest,
  type Operation,
  type Progress,
} from './team-operator';
import { own } from './permissions';
import { editSettings } from './settings';
import { createTeam } from './teams';
import { positions } from './team-templates';

const usage = `npm run team -- create PROJECT [--template standard] [--coordinator NAME]
  [--principal NAME] [--architect NAME] [--lead NAME] [--researcher NAME]
  [--dev NAME ...]
  [--developers COUNT] [--goal TEXT] [--tracker TEXT] [--dry-run]
  [--provision --repo OWNER/REPO [--checkout PATH] [--codex-env ID] [--steer-command PATH] [--detach]]
npm run team -- status PROJECT
npm run team -- resume PROJECT [--agent NAME [--session ID | --confirm-no-session]] [--checkout PATH] [--codex-env ID] [--detach]
npm run team -- pair NAME SESSION_ID [--steer-command PATH]

Use --provision with a running Octagon service configured with OCTAGON_CLOUD_URL.
For manual creation and pairing, stop Octagon before editing.`;

function show(progress: Progress) {
  console.log('#' + progress.team + ' · ' + progress.repo);
  for (const agent of progress.agents)
    console.log(
      '  @' +
        agent.id +
        ' · ' +
        agent.role +
        ' · ' +
        agent.provider +
        ' · ' +
        agent.environment +
        ' · ' +
        agent.model +
        (agent.actualModel
          ? ' (reported ' + agent.actualModel + ')'
          : ' (unverified)') +
        ' · ' +
        agent.state +
        (agent.busy ? '…' : '') +
        (agent.session ? ' · ' + agent.session : '') +
        (agent.reason ? ' · ' + agent.reason : ''),
    );
}

async function manage(input: Operation, detach = false) {
  const db = databasePath();
  let progress = await operatorRequest(db, input);
  show(progress);
  if (input.action === 'create' && input.preview)
    return console.log('No changes made.');
  if (input.action === 'status' || detach) return;
  const selected = (a: Progress['agents'][number]) =>
    input.action !== 'resume' || !input.agent || a.id === input.agent;
  while (progress.agents.some((a) => selected(a) && a.busy)) {
    await sleep(1500);
    const next = await operatorRequest(db, {
      action: 'status',
      team: input.team,
    });
    if (JSON.stringify(next) !== JSON.stringify(progress)) show(next);
    progress = next;
  }
  if (progress.agents.some((a) => selected(a) && a.state !== 'ready')) {
    process.exitCode = 1;
    console.error(
      'Incomplete. Run npm run team -- resume ' +
        input.team +
        ' after resolving the reported problems.',
    );
  }
}

async function control(action: 'resume' | 'status', args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      agent: { type: 'string' },
      session: { type: 'string' },
      'confirm-no-session': { type: 'boolean' },
      checkout: { type: 'string' },
      'codex-env': { type: 'string' },
      detach: { type: 'boolean' },
    },
  });
  if (
    positionals.length !== 1 ||
    (action === 'status' && Object.keys(values).length)
  )
    throw new Error(usage);
  const team = positionals[0];
  return manage(
    action === 'status'
      ? { action, team }
      : {
          action,
          team,
          agent: values.agent?.replace(/^@/, ''),
          session: values.session,
          noSession: values['confirm-no-session'],
          checkout: values.checkout ? resolve(values.checkout) : undefined,
          codexEnv: values['codex-env'],
        },
    values.detach,
  );
}

function create(args: string[], envFile: string) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      template: { type: 'string', default: 'standard' },
      provision: { type: 'boolean' },
      repo: { type: 'string' },
      checkout: { type: 'string' },
      'codex-env': { type: 'string' },
      'steer-command': { type: 'string' },
      detach: { type: 'boolean' },
      coordinator: { type: 'string' },
      principal: { type: 'string' },
      architect: { type: 'string' },
      lead: { type: 'string' },
      researcher: { type: 'string' },
      dev: { type: 'string', multiple: true },
      developers: { type: 'string' },
      goal: { type: 'string' },
      tracker: { type: 'string' },
      'dry-run': { type: 'boolean' },
    },
  });
  if (positionals.length !== 1) throw new Error(usage);
  if (values.developers !== undefined && !/^\d+$/.test(values.developers))
    throw new Error('Invalid --developers count');
  const [team] = positionals;
  const preview = values['dry-run'];
  const one = (name?: string) => (name === undefined ? undefined : [name]);
  const options = {
    team,
    preview,
    template: values.template,
    coordinator: values.coordinator,
    goal: values.goal,
    tracker: values.tracker,
    developers:
      values.developers === undefined ? undefined : Number(values.developers),
    overrides: {
      principal: one(values.principal),
      architect: one(values.architect),
      lead: one(values.lead),
      researcher: one(values.researcher),
      dev: values.dev,
    },
  };
  if (values.provision) {
    if (!values.repo) throw new Error('--provision requires --repo OWNER/REPO');
    const checkout = values.checkout ?? '../' + values.repo.split('/')[1];
    return manage(
      {
        action: 'create',
        ...options,
        repo: values.repo,
        checkout: resolve(checkout),
        codexEnv: values['codex-env'] ?? process.env.OCTAGON_CODEX_ENV,
        steerCommand:
          values['steer-command'] ?? process.env.OCTAGON_CODEX_STEER_COMMAND,
      },
      values.detach,
    );
  }
  if (
    values.repo ||
    values.checkout ||
    values['codex-env'] ||
    values['steer-command'] ||
    values.detach
  )
    throw new Error('Use --provision for cloud setup');
  const { project, assignments, roles } = createTeam(options, envFile);
  console.log(
    `${preview ? 'Preview' : 'Created'}  #${team} · private · ${project.template} · coordinator @${project.coordinator}`,
  );
  if (roles.length)
    console.log('New roles with team grants · ' + roles.join(', '));
  for (const { id, position } of assignments) {
    const { role, provider, model } = project[position]!;
    console.log(`  @${id} · ${role} · ${provider} · ${model}`);
  }
  console.log(
    preview
      ? 'No changes made.'
      : 'Local identities ready. Cloud sessions still need pairing with npm run team -- pair NAME SESSION_ID.',
  );
}

async function pair(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { 'steer-command': { type: 'string' } },
  });
  if (positionals.length !== 2) throw new Error(usage);
  const id = positionals[0].replace(/^@/, '').toLowerCase();
  const session_id = positionals[1];
  const steer_command = values['steer-command'];
  const token_sha256 = await readFingerprint();
  if (!/^[a-f0-9]{64}$/.test(token_sha256))
    throw new Error('Invalid fingerprint');
  editSettings((settings) => {
    const participant = own(settings.participants, id);
    if (
      !participant ||
      participant.kind !== 'agent' ||
      participant.runtime.type !== 'manual'
    )
      throw new Error('Choose an unpaired project agent');
    const matches = Object.entries(settings.projects).flatMap(
      ([team, project]) =>
        settings.teams[team].includes(id)
          ? positions
              .map((slot) => project[slot])
              .filter((slot) => slot?.role === participant.role)
          : [],
    );
    if (matches.length !== 1)
      throw new Error('Expected a single matching project agent');
    const type = matches[0]!.provider;
    if (type === 'claude_cloud' && steer_command !== undefined)
      throw new Error('--steer-command requires a Codex Cloud agent');
    participant.runtime =
      type === 'claude_cloud'
        ? { type, session_id, token_sha256, command: 'claude' }
        : { type, session_id, token_sha256, command: 'codex', steer_command };
  });
  console.log(
    `Paired @${id}. Check the workspace with get_identity after restarting Octagon.`,
  );
}

async function readFingerprint() {
  process.stdout.write('Cloud credential fingerprint (SHA-256) > ');
  const input = createInterface({ input: process.stdin });
  for await (const line of input) return line.trim();
  throw new Error('Missing fingerprint');
}

async function main([command, ...args]: string[]) {
  if (!command || command === '--help') return console.log(usage);
  const envFile = process.env.OCTAGON_ENV_FILE ?? '.env';
  loadEnv({ path: envFile });
  if (command === 'create') return create(args, envFile);
  if (command === 'resume' || command === 'status')
    return control(command, args);
  if (command === 'pair') return pair(args);
  throw new Error(usage);
}

main(process.argv.slice(2)).catch((error) => {
  console.error(
    '[octagon]',
    error instanceof Error ? error.message : 'Team setup failed',
  );
  process.exitCode = 1;
});
