import { z } from 'zod';
import type { PlatformConfig } from './types';

export const positions = ['architect', 'lead', 'researcher', 'dev'] as const;

export type Position = (typeof positions)[number];

export const repository = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,99}$/);

// Keep the order stable so a preview and a subsequent creation agree.
const names = {
  architect:
    'bridge tower pillar arch spire dome beam porch cedar oak harbor ridge stone maple garden plaza summit field grove cliff terrace meadow pine valley',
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
    z
      .strictObject({
        role: id.default(role),
        provider: z.enum(['claude_cloud', 'codex_cloud']).default(provider),
        model: z.string().trim().min(1).max(150).default(model),
      })
      .prefault({});
  const plan = z.strictObject({
    architect: slot('architect', 'claude_cloud', 'opus-5.6'),
    lead: slot('lead', 'codex_cloud', 'gpt-6.3-astra'),
    researcher: slot('researcher', 'codex_cloud', 'gpt-6.3-astra'),
    dev: slot('dev', 'codex_cloud', 'sol'),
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
  const unique = (spec: z.infer<typeof plan>) =>
    new Set(positions.map((p) => spec[p].role)).size === positions.length;
  const template = plan
    .extend({
      developers: z.int().nonnegative().default(0),
    })
    .refine(unique);
  const project = plan
    .extend({
      template: id,
      coordinator: id,
      repo: repository.optional(),
      goal: z.string().trim().min(1).max(2000).optional(),
      tracker: z.string().trim().min(1).max(500).optional(),
    })
    .refine(unique);

  return {
    name_pools: z
      .strictObject({
        architect: pool('architect'),
        lead: pool('lead'),
        researcher: pool('researcher'),
        dev: pool('dev'),
      })
      .prefault({}),
    team_templates: z.record(id, template).prefault({ standard: {} }),
    projects: z.record(id, project).default({}),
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
  const role = config.projects[team][slot].role;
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
      (key) => project[key].role === participant.role,
    );
    if (!position) continue;
    const members = (key: Position) =>
      projectMembers(config, team, key)
        .map((id) => '@' + id)
        .join(', ');
    const coordinator = '@' + project.coordinator;
    const architect = members('architect');
    const lead = members('lead');
    const developers = members('dev');
    const tracker = project.tracker
      ? `Use your own tools for the team's issue tracker (${project.tracker}).`
      : `Use your own tools for the project's issue tracker.`;
    instructions.push(
      `#${team} — coordinator ${coordinator}, architect ${architect}, lead ${lead}, researcher ${members('researcher')}${developers ? ', developers ' + developers : ''}.`,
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
    switch (position) {
      case 'architect':
        instructions.push(
          project.tracker
            ? 'Report tracker access failures to the coordinator.'
            : `If no tracker exists, create an adjacent ${team}-issues repository with Markdown issues. Report access failures separately.`,
          `When asked for a plan or when ${coordinator} indicates the relevant PRs have been merged, prioritize open issues by the project goal and propose a plan for the next one. If none are open, say so. Wait for fresh approval of each plan.`,
          `On approval from ${coordinator}, assign the issue and plan to ${lead} by DM with wake=true. Review the resulting PRs as part of that approval. Return findings to ${lead} with wake=true and review each revision until ready. Send links to ${coordinator} for final approval and merge.`,
        );
        break;
      case 'lead': {
        const runtime = participant.runtime.type;
        const platform = runtime === 'manual' ? project.lead.provider : runtime;
        const policy =
          platform === 'claude_cloud' ||
          platform === 'claude_code' ||
          platform === 'anthropic'
            ? project.delegation.claude
            : project.delegation.codex;
        instructions.push(
          `Own implementation, testing and delivery. Delegate to Octagon developers first by DM with wake=true. If none are available, delegate to ${policy.min_agents}–${policy.max_agents} native ${policy.model} subagents according to scope. Report unavailable tools or models.`,
          `Coordinate, review, integrate and test their work. Submit the PRs and DM links to ${architect} with wake=true for review. Address findings and request review again with wake=true until ready. Leave merging to ${coordinator}.`,
        );
        break;
      }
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
