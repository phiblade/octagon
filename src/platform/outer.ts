import type { DiscordRoom } from './types';

/** IDs here are opaque outside their binding. They never become tool message IDs. */
export interface ExternalPost {
  id: string;
  nonce?: string | number;
  author: string;
  text: string;
  at: number;
  mentions: string[];
  everyone: boolean;
  here: boolean;
  webhook: boolean;
  bot?: boolean;
}

/** Only a definitive refusal can be retried without operator reconciliation. */
export class RoomRateLimit extends Error {
  constructor(
    message: string,
    readonly retryAfterMs: number,
  ) {
    super(message);
  }
}

export class RoomRefusal extends Error {}

export class RoomDeleted extends RoomRefusal {}

export class RoomAccessDenied extends RoomRefusal {}

export function roomFailure(error: unknown, fallback: string) {
  if (error instanceof RoomAccessDenied) return 'room_access_denied';
  if (error instanceof RoomDeleted) return 'room_channel_or_guild_missing';
  if (error instanceof RoomRateLimit) return 'room_rate_limited';
  return fallback;
}

export interface RoomTransport {
  /** Check the binding and return the publishing account ID. */
  connect(binding: DiscordRoom): Promise<string>;
  /** Return the ID of the last post, or '0' in an empty channel. */
  latest(binding: DiscordRoom): Promise<string>;
  /** Return the next page in ascending ID order, including empty/ignored posts. */
  after(binding: DiscordRoom, cursor: string): Promise<ExternalPost[]>;
  /** Only a definitively deleted message returns undefined. */
  get(binding: DiscordRoom, id: string): Promise<ExternalPost | undefined>;
  /** A page ending at the requested ID. Only the requested IDs may be returned. */
  getPage?(
    binding: DiscordRoom,
    ids: readonly string[],
  ): Promise<Map<string, ExternalPost | Error>>;
  send(binding: DiscordRoom, text: string, nonce: string): Promise<string>;
  close(): Promise<void>;
}

export type RoomReader = Pick<RoomTransport, 'get'>;
