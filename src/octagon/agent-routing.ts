import {
  agentParticipant,
  DirectConversation,
  directConversation,
} from './hub';
import { OctagonConfig } from './config';
import { allowsDiscordDM } from './dm-policy';

export interface AgentDirectRoute {
  recipient: string;
  sender: string;
}

/** One directed internal inbox. Replies are routed into the reciprocal inbox. */
export function agentDirectConversation(
  recipient: string,
  sender: string,
): DirectConversation {
  return directConversation(
    { protocol: 'octagon', account: recipient },
    agentParticipant(recipient),
    agentParticipant(sender),
    sender,
  );
}

export function agentDirectRoute(id: string): AgentDirectRoute | undefined {
  const match = /^octagon:direct:([a-z][a-z0-9_]*):([a-z][a-z0-9_]*)$/.exec(id);
  return match ? { recipient: match[1], sender: match[2] } : undefined;
}

/**
 * A target is reachable when configured, when its inbound policy admits the
 * sender, or when it contacted the sender before. A blacklist remains a veto.
 */
export function permittedAgentTargets(
  config: OctagonConfig,
  sender: string,
  previousContacts: string[] = [],
): string[] {
  const botId = config.agents[sender]?.discord_bot_id;
  if (!botId) return [];
  const contacts = new Set(previousContacts);
  const configured = new Set(
    config.agents[sender].allowed
      .filter((target) => /^@[a-z]/.test(target))
      .map((target) => target.slice(1)),
  );
  return Object.keys(config.agents)
    .filter((recipient) => {
      if (recipient === sender) return false;
      const target = config.agents[recipient];
      if (target.dm_blacklist?.includes(botId)) return false;
      return (
        allowsDiscordDM(config, recipient, botId) ||
        contacts.has(recipient) ||
        configured.has(recipient)
      );
    })
    .sort();
}
