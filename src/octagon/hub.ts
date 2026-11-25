import { OperationState, Reconciliation } from '../native/types';

export interface HubAddress {
  protocol: string;
  id: string;
}

export interface Participant {
  /** Stable Octagon identity. Agent aliases are used directly. */
  id: string;
  kind: 'agent' | 'human';
  display_name: string;
  address?: HubAddress;
}

export interface Hub {
  protocol: string;
  /** Provider account or bot identity within this protocol. */
  account: string;
}

export interface DirectConversation {
  id: string;
  kind: 'direct';
  hub: Hub;
  participants: [Participant, Participant];
}

export interface RoomConversation {
  id: string;
  kind: 'room';
  hub: Hub;
  name: string;
  participants: Participant[];
}

export type Conversation = DirectConversation | RoomConversation;

/** A normalized event accepted by the durable coordination core. */
export interface HubMessage {
  /** Opaque and unique within the conversation. */
  id: string;
  /** Monotonic unsigned integer supplied or assigned by the hub adapter. */
  sequence: string;
  conversation_id: string;
  author: Participant;
  text: string;
  timestamp: number;
  revision: number;
  nonce?: string;
  /** Undefined wakes every local participant; an empty list is passive. */
  wake_agents?: string[];
  source: HubAddress;
}

export interface HubMessageReference {
  id: string;
  sequence: string;
  conversation_id: string;
}

export type PublicationDestination =
  | { type: 'agent'; agent: string }
  | { type: 'user'; protocol: string; user: string }
  | { type: 'room'; room: string };

/** Durable outbound text, independent of the hub that eventually publishes it. */
export interface Publication {
  id: string;
  batch_id: string;
  position: number;
  content: string;
  nonce: string;
  mention_ids: string[];
  /** Absent means reply to the conversation that produced the batch. */
  destination?: PublicationDestination;
  state: OperationState;
  attempts: number;
  checks: number;
  retry_at: number;
  error: string | null;
  remote_id: string | null;
}

export interface PublicationTransport {
  publish(
    conversationId: string,
    publication: Publication,
  ): Promise<{ remoteId: string }>;
  reconcile(
    conversationId: string,
    publication: Publication,
  ): Promise<Reconciliation<{ remoteId: string }>>;
}

export type AgentStatusPhase = 'idle' | 'working' | 'blocked' | 'error';

/** Semantic agent state independent of any hub's presence vocabulary. */
export interface AgentStatus {
  phase: AgentStatusPhase;
  detail?: string;
  since: number;
}

/** A hub-wide status publisher. One agent may have several conversation scopes. */
export interface AgentStatusTransport {
  set(agentId: string, status: AgentStatus): void;
}

export function agentParticipant(
  id: string,
  displayName = id,
  address?: HubAddress,
): Participant {
  return {
    id,
    kind: 'agent',
    display_name: displayName,
    ...(address ? { address } : {}),
  };
}

export function humanParticipant(
  protocol: string,
  nativeId: string,
  displayName = nativeId,
): Participant {
  return {
    id: `${protocol}:user:${nativeId}`,
    kind: 'human',
    display_name: displayName,
    address: { protocol, id: nativeId },
  };
}

export function directConversation(
  hub: Hub,
  local: Participant,
  peer: Participant,
  stableKey: string,
): DirectConversation {
  for (const value of [hub.protocol, hub.account, stableKey])
    if (!value || value.includes('|'))
      throw new Error('Invalid direct-conversation identity');
  if (local.id === peer.id)
    throw new Error('A direct conversation requires two participants');
  return {
    id: `${hub.protocol}:direct:${hub.account}:${stableKey}`,
    kind: 'direct',
    hub,
    participants: [local, peer],
  };
}


export function roomConversation(
  hub: Hub,
  name: string,
  participants: Participant[],
  stableKey: string,
): RoomConversation {
  for (const value of [hub.protocol, hub.account, stableKey])
    if (!value || value.includes('|'))
      throw new Error('Invalid room-conversation identity');
  if (!name || participants.length === 0)
    throw new Error('A room conversation requires a name and participants');
  if (
    new Set(participants.map((participant) => participant.id)).size !==
    participants.length
  )
    throw new Error('A room conversation contains duplicate participants');
  return {
    id: `${hub.protocol}:room:${hub.account}:${stableKey}`,
    kind: 'room',
    hub,
    name,
    participants,
  };
}
