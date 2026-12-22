import type { DiscordRoom } from './types';

/** IDs here are opaque outside their binding. They never become tool message IDs. */
export interface ExternalPost {
  id: string;
  author: string;
  text: string;
  at: number;
  mentions: string[];
  everyone: boolean;
  here: boolean;
  webhook: boolean;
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
  send(binding: DiscordRoom, text: string, nonce: string): Promise<string>;
  close(): Promise<void>;
}
