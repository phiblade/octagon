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

/** A target's inbound DM policy authorizes messages from the sender's bot identity. */
export function permittedAgentTargets(
  config: OctagonConfig,
  sender: string,
): string[] {
  const botId = config.agents[sender]?.discord_bot_id;
  if (!botId) return [];
  return Object.keys(config.agents)
    .filter(
      (recipient) =>
        recipient !== sender && allowsDiscordDM(config, recipient, botId),
    )
    .sort();
}
