import { OctagonConfig } from './config';

export interface DiscordDirectRoute {
  agent: string;
  userId: string;
}

/** Blacklist denies first; a defined whitelist then limits the remaining peers. */
export function allowsDiscordDM(
  config: OctagonConfig,
  agentId: string,
  userId: string,
): boolean {
  const agent = config.agents[agentId];
  if (!agent) return false;
  if (agent.discord_bot_id === userId) return false;
  if (agent.dm_blacklist?.includes(userId)) return false;
  return (
    agent.dm_whitelist === undefined || agent.dm_whitelist.includes(userId)
  );
}

export function registeredAgentForBot(
  config: OctagonConfig,
  userId: string,
): string | undefined {
  return Object.entries(config.agents).find(
    ([, agent]) => agent.discord_bot_id === userId,
  )?.[0];
}

/** Whitelisted and previously admitted humans are addressable; blacklists revoke. */
export function permittedDiscordRecipients(
  config: OctagonConfig,
  agentId: string,
  admittedUsers: string[] = [],
): string[] {
  const agent = config.agents[agentId];
  if (!agent) return [];
  const configured = agent.allowed
    .filter((target) => /^@\d+$/.test(target))
    .map((target) => target.slice(1));
  return [
    ...new Set([
      ...(agent.dm_whitelist ?? []),
      ...admittedUsers,
      ...configured,
    ]),
  ]
    .filter(
      (userId) =>
        userId !== agent.discord_bot_id &&
        !registeredAgentForBot(config, userId) &&
        !agent.dm_blacklist?.includes(userId),
    )
    .sort();
}

export function discordDirectRoute(id: string): DiscordDirectRoute | undefined {
  const match = /^discord:direct:([a-z][a-z0-9_]*):([1-9]\d{0,19})$/.exec(id);
  return match ? { agent: match[1], userId: match[2] } : undefined;
}

/** External peers to reopen at startup; registered bot IDs remain internal routes. */
export function startupDiscordDMs(
  config: OctagonConfig,
  registered: string[],
): DiscordDirectRoute[] {
  const routes = new Map<string, DiscordDirectRoute>();
  for (const [agent, settings] of Object.entries(config.agents))
    for (const userId of settings.dm_whitelist ?? [])
      if (
        !registeredAgentForBot(config, userId) &&
        allowsDiscordDM(config, agent, userId)
      )
        routes.set(`${agent}:${userId}`, { agent, userId });
  for (const id of registered) {
    const route = discordDirectRoute(id);
    if (
      route &&
      config.agents[route.agent] &&
      !registeredAgentForBot(config, route.userId) &&
      allowsDiscordDM(config, route.agent, route.userId)
    )
      routes.set(`${route.agent}:${route.userId}`, route);
  }
  return [...routes.values()];
}
