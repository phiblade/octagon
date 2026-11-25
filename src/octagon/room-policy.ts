import { OctagonConfig } from './config';

export function allowsRoom(
  config: OctagonConfig,
  roomId: string,
  agentId: string,
): boolean {
  const room = config.rooms[roomId];
  if (!room || !config.agents[agentId]) return false;
  if (room.agent_blacklist?.includes(agentId)) return false;
  return (
    room.agent_whitelist === undefined ||
    room.agent_whitelist.includes(agentId)
  );
}

export function roomParticipants(
  config: OctagonConfig,
  roomId: string,
): string[] {
  return Object.keys(config.agents)
    .filter((agent) => allowsRoom(config, roomId, agent))
    .sort();
}

export function resolveRoom(
  config: OctagonConfig,
  reference: string,
): string | undefined {
  if (config.rooms[reference]) return reference;
  return Object.entries(config.rooms).find(
    ([, room]) => room.room_id === reference,
  )?.[0];
}

/** Canonical aliases and native IDs are both valid, explicit room targets. */
export function permittedRoomTargets(
  config: OctagonConfig,
  agentId: string,
): string[] {
  return Object.entries(config.rooms)
    .filter(([room]) => allowsRoom(config, room, agentId))
    .flatMap(([room, settings]) => [`#${room}`, `#${settings.room_id}`])
    .sort();
}
