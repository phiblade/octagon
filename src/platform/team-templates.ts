import { z } from 'zod';
import type { PlatformConfig } from './types';

export const positions = [
  'principal',
  'architect',
  'lead',
  'researcher',
  'dev',
] as const;

export type Position = (typeof positions)[number];

export const repository = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,99}$/);

// Keep the order stable so a preview and a subsequent creation agree.
const planners =
  'bridge tower pillar arch spire dome beam porch cedar oak harbor ridge stone maple garden plaza summit field grove cliff terrace meadow pine valley';
const names: Record<Position, string> = {
  principal: planners,
  architect: planners,
  lead: 'forge helm anchor compass copper flint beacon captain arrow brass drum steel silver river pilot spark trail torch ranger stride sail wing rocket rally',
  researcher:
    'scout lens quill atlas sage owl fern ink comet willow moss star reed brook pearl page shell robin prism lake moon cloud sky leaf',
  dev: 'chip bolt wrench gear hammer rivet wire nail brick wheel link peg socket spring switch button lever clamp hinge pin cable spool key latch block panel brush drill paint chalk pen pencil',
};

const policy = z
  .strictObject({
    model: z.string().trim().min(1).max(150),
    min_agents: z.int().positive(),
    max_agents: z.int().positive(),
  })
  .refine((p) => p.min_agents <= p.max_agents, 'Invalid delegation range');

// A team is run by a principal, or by a separate architect and lead. Fill in the
// slots a template omits before validation. Saved projects already list theirs.
function fillSlots(value: unknown, developers?: number) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  if ('architect' in value || 'lead' in value)
    return 'principal' in value ? value : { architect: {}, lead: {}, ...value };
  return {
    principal: {},
    ...(developers === undefined ? {} : { developers }),
    ...value,
  };
}

export function teamSchemas(id: z.ZodString) {
  const pool = (position: Position) =>
    z
      .array(
        id.refine(
          (word) =>
            !['here', 'everyone'].includes(word) && !word.startsWith('guest_'),
        ),
      )
      .refine((values) => new Set(values).size === values.length)
      .default(() => names[position].split(' '));
  const slot = (
    role: Position,
    provider: 'claude_cloud' | 'codex_cloud',
    model: string,
  ) =>
    z.strictObject({
      role: id.default(role),
      provider: z.enum(['claude_cloud', 'codex_cloud']).default(provider),
      model: z.string().trim().min(1).max(150).default(model),
    });
  const plan = z.strictObject({
    principal: slot('principal', 'claude_cloud', 'opus-5.6').optional(),
    architect: slot('architect', 'claude_cloud', 'opus-5.6').optional(),
    lead: slot('lead', 'codex_cloud', 'gpt-6.3-astra').optional(),
    researcher: slot('researcher', 'codex_cloud', 'gpt-6.3-astra').optional(),
    dev: slot('dev', 'codex_cloud', 'sol').prefault({}),
    delegation: z
      .strictObject({
        codex: policy.default({ model: 'sol', min_agents: 1, max_agents: 4 }),
        claude: policy.default({
          model: 'sonnet',
          min_agents: 1,
          max_agents: 4,
        }),
      })
      .prefault({}),
  });
  const valid = (spec: z.infer<typeof plan>) => {
    const roles = positions.flatMap((p) => spec[p]?.role ?? []);
    return (
      new Set(roles).size === roles.length &&
      (spec.principal
        ? !spec.architect && !spec.lead
        : !!spec.architect && !!spec.lead)
    );
  };
  const template = plan
    .extend({
      developers: z.int().nonnegative().default(0),
    })
    .refine(valid);
  const project = plan
    .extend({
      template: id,
      coordinator: id,
      repo: repository.optional(),
      goal: z.string().trim().min(1).max(2000).optional(),
      tracker: z.string().trim().min(1).max(500).optional(),
    })
    .refine(valid);

  return {
    name_pools: z
      .strictObject({
        principal: pool('principal'),
        architect: pool('architect'),
        lead: pool('lead'),
        researcher: pool('researcher'),
        dev: pool('dev'),
      })
      .prefault({}),
    team_templates: z
      .record(
        id,
        z.preprocess((value) => fillSlots(value, 2), template),
      )
      .prefault({ standard: {} }),
    projects: z
      .record(
        id,
        z.preprocess((value) => fillSlots(value), project),
      )
      .default({}),
  };
}

export type Project = z.infer<
  ReturnType<typeof teamSchemas>['projects']
>[string];

export function projectMembers(
  config: PlatformConfig,
  team: string,
  slot: Position,
) {
  const role = config.projects[team][slot]?.role;
  return config.teams[team].filter(
    (id) =>
      config.participants[id].role === role &&
      config.participants[id].kind === 'agent',
  );
}

export function validateProjects(
  config: PlatformConfig,
  channels: Record<string, { teams: string[] }>,
) {
  for (const [team, project] of Object.entries(config.projects)) {
    if (
      !config.teams[team]?.includes(project.coordinator) ||
      config.participants[project.coordinator].kind !== 'human' ||
      !channels[team]?.teams.includes(team)
    )
      throw new Error(
        `Project ${team} needs its team, coordinator and channel`,
      );
    for (const position of positions) {
      if (
        position !== 'dev' &&
        project[position] &&
        projectMembers(config, team, position).length !== 1
      )
        throw new Error(`Project ${team} needs one ${position}`);
    }
  }
}

// Only the agent interprets the conversation. The relay has no issue tracker,
// merge event, text matcher or implicit source of command authority.
export function projectInstructions(
  config: PlatformConfig,
  actor: string,
): string {
  const participant = config.participants[actor];
  if (participant.kind !== 'agent') return '';
  const instructions: string[] = [];
  for (const [team, project] of Object.entries(config.projects ?? {})) {
    if (!config.teams[team].includes(actor)) continue;
    const position = positions.find(
      (key) => project[key]?.role === participant.role,
    );
    if (!position) continue;
    const members = (key: Position) =>
      projectMembers(config, team, key)
        .map((id) => '@' + id)
        .join(', ');
    const coordinator = '@' + project.coordinator;
    const architect = members('architect');
    // The principal does the work of both the architect and the lead.
    const lead = members(project.principal ? 'principal' : 'lead');
    const roster = positions
      .filter((key) => key !== 'dev' && project[key])
      .map((key) => `${key} ${members(key)}`);
    const developers = members('dev');
    if (developers) roster.push('developers ' + developers);
    const tracker = project.tracker
      ? `Use your own tools for the team's issue tracker (${project.tracker}).`
      : `Use your own tools for the project's issue tracker.`;
    instructions.push(
      `#${team} — coordinator ${coordinator}, ${roster.join(', ')}.`,
      ...(project.repo
        ? [
            `Repository ${project.repo}. Locate the checkout with python3 -I "$HOME/.local/share/octagon/octagon.py" --project.`,
          ]
        : []),
      project.goal
        ? `Project goal — ${project.goal}`
        : 'Follow the current stated project goal.',
      tracker,
    );
    const planning = [
      project.tracker
        ? 'Report tracker access failures to the coordinator.'
        : `If no tracker exists, create an adjacent ${team}-issues repository with Markdown issues. Report access failures separately.`,
      `When asked for a plan or when ${coordinator} indicates the relevant PRs have been merged, prioritize open issues by the project goal and propose a plan for the next one. If none are open, say so. Wait for fresh approval of each plan.`,
    ];
    const delegation = (slot: 'principal' | 'lead') => {
      const runtime = participant.runtime.type;
      const platform = runtime === 'manual' ? project[slot]!.provider : runtime;
      const policy =
        platform === 'claude_cloud' ||
        platform === 'claude_code' ||
        platform === 'anthropic'
          ? project.delegation.claude
          : project.delegation.codex;
      return `Delegate to Octagon developers first by DM with wake=true. If none are available, delegate to ${policy.min_agents}–${policy.max_agents} native ${policy.model} subagents according to scope. Report unavailable tools or models.`;
    };
    switch (position) {
      case 'principal':
        instructions.push(
          ...planning,
          `On approval from ${coordinator}, own delivery of the plan. Split it into small independent assignments and state the acceptance checks for each one. ${delegation('principal')}`,
          `Review, integrate and test their work against those checks. Return findings with wake=true and review each revision until ready. Submit the PRs and send links to ${coordinator} for final approval. Leave merging to ${coordinator}.`,
        );
        break;
      case 'architect':
        instructions.push(
          ...planning,
          `On approval from ${coordinator}, assign the issue and plan to ${lead} by DM with wake=true. Review the resulting PRs as part of that approval. Return findings to ${lead} with wake=true and review each revision until ready. Send links to ${coordinator} for final approval and merge.`,
        );
        break;
      case 'lead':
        instructions.push(
          `Own implementation, testing and delivery. ${delegation('lead')}`,
          `Coordinate, review, integrate and test their work. Submit the PRs and DM links to ${architect} with wake=true for review. Address findings and request review again with wake=true until ready. Leave merging to ${coordinator}.`,
        );
        break;
      case 'researcher':
        instructions.push(
          'Develop subject-matter expertise, investigate questions, verify assumptions, and surface relevant findings. Answer questions from teammates proactively and support your conclusions with evidence.',
        );
        break;
      case 'dev':
        instructions.push(
          `Implement assigned work, verify it, and report results and blockers to ${lead} by DM with wake=true.`,
        );
    }
  }
  return instructions.join('\n');
}
