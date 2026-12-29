/** Public projection shared by the native chat server and its clients. */
export interface Activity {
  latest: number;
  unread: number;
}

export interface ChatChannel extends Activity {
  id: string;
  name: string;
  members: string[];
  visibility: 'private' | 'public';
  mentions: boolean;
  prefix?: string;
}

export interface Contact extends Activity {
  id: string;
  name: string;
  role: string;
  model?: string;
  kind: 'agent' | 'human';
  writable: boolean;
  status:
    | 'running'
    | 'dispatching'
    | 'checking'
    | 'idle'
    | 'paused'
    | 'review'
    | 'unknown'
    | 'manual'
    | 'awaiting ack'
    | 'human';
  active: boolean;
  wake: boolean;
  admin: boolean;
  command: boolean;
}

export interface ChatSnapshot {
  me: { id: string; name: string; role: string };
  channels: ChatChannel[];
  contacts: Contact[];
}

export interface ChatMessage {
  id: number;
  from: string;
  to: string;
  at: number;
  text: string;
  mentions?: string[];
}
