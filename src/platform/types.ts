import type { DatabaseSync } from 'node:sqlite';

export type RuntimeConfig =
  | { type: 'manual' }
  | { type: 'openai'; model: string; api_key_env: string }
  | {
      type: 'anthropic';
      model: string;
      api_key_env: string;
      max_tokens?: number;
    }
  | {
      type: 'kindroid';
      webhook_url_env: string;
      webhook_secret_env: string;
      kin_id: string;
    }
  | { type: 'webhook'; url_env: string; secret_env: string; steer: boolean }
  | { type: 'claude_code'; model?: string; workspace: string; command: string }
  | { type: 'codex'; model: string; workspace: string; command: string };

export interface Participant {
  name: string;
  role: string;
  kind: 'human' | 'agent';
  token_env: string;
  block: string[];
  runtime: RuntimeConfig;
}

export interface Grant {
  scope: 'team' | 'global';
  to: string[];
}

export interface Role {
  instructions: string;
  message: Grant[];
  wake: Grant[];
  steer: Grant[];
  command: Grant[];
}

export interface DiscordRoom {
  type: 'discord';
  guild_id: string;
  channel_id: string;
  targets: Record<string, string>;
  relay_targets: string[];
  allow_bare_aliases: boolean;
  roles: Record<string, string>;
  identities: Record<string, string>;
  everyone: boolean;
  here: boolean;
}

export interface PlatformConfig {
  version: 8;
  database_path: string;
  discord?: { token_env: string; poll_seconds: number };
  server: {
    host: string;
    port: number;
    allowed_hosts: string[];
    public_url?: string;
  };
  participants: Record<string, Participant>;
  roles: Record<string, Role>;
  teams: Record<string, string[]>;
  rooms: Record<
    string,
    {
      name: string;
      visibility: 'public' | 'private';
      members: string[];
      mentions: boolean;
      transport?: DiscordRoom;
    }
  >;
}

export interface SendInput {
  to: string;
  text: string;
  wake?: boolean;
  mentions?: string[];
  key?: string;
}

export interface ToolInputs {
  get_identity: Record<string, never>;
  list_contacts: Record<string, never>;
  list_rooms: Record<string, never>;
  send_message: SendInput;
  check_messages: { after?: number; limit?: number };
  acknowledge_messages: { ids: number[] };
  get_history: { with: string; before?: number; limit?: number };
}

export type ToolName = keyof ToolInputs;

export class ToolError extends Error {}

export interface Notification {
  id: number;
  wake: boolean;
  steer: boolean;
}

export interface NotificationStore {
  readonly db: DatabaseSync;
  pending(agent: string): Notification[];
  notified(agent: string, ids: number[]): void;
}

export interface AgentRuntime {
  start(prompt: string, signal: AbortSignal): Promise<void>;
  steer?(prompt: string, signal: AbortSignal): Promise<void>;
  close?(): Promise<void>;
}
