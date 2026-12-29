import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { splitReply } from '../native/batching';
import {
  Batch,
  BatchMember,
  AgentReply,
  PermanentFailure,
  StoredMessage,
} from '../native/types';
import { OctagonConfig } from './config';
import { roleIds, roleTemplates, RoleId } from './roles';
import {
  assembleDMBatch,
  DMAction,
  DMResponse,
  parseDMResponse,
  bootstrapInstructions,
} from './dm-protocol';
import {
  Conversation,
  HubMessage,
  HubMessageReference,
  Publication,
  PublicationDestination,
} from './hub';

interface Message extends HubMessage {
  versions: Record<string, { text: string; display_name: string }>;
  deleted: boolean;
  activated: boolean;
  observed_at: number;
  known_to: string | null;
  authorActivation?: {
    revision: number;
    previous: Pick<Schedule, 'revision' | 'due'>;
  };
}

interface Receipt {
  agent: string;
  message: string;
  version: number;
  offset: number;
  attempted: boolean;
  delivered: boolean;
}

type Tombstone = HubMessageReference;

function compatibleConversationIdentity(
  previous: Conversation | null,
  current: Conversation | null,
): boolean {
  if (JSON.stringify(previous) === JSON.stringify(current)) return true;
  if (previous?.kind !== 'room' || current?.kind !== 'room') return false;
  const { participants: oldParticipants, ...oldRoom } = previous;
  const { participants: newParticipants, ...newRoom } = current;
  if (JSON.stringify(oldRoom) !== JSON.stringify(newRoom)) return false;
  const oldIds = new Set(oldParticipants.map((participant) => participant.id));
  return (
    oldParticipants.every((participant) =>
      newParticipants.some(
        (candidate) =>
          candidate.id === participant.id &&
          JSON.stringify(candidate) === JSON.stringify(participant),
      ),
    ) &&
    newParticipants.every(
      (participant) =>
        oldIds.has(participant.id) || participant.kind === 'agent',
    )
  );
}

export interface AgentState {
  id: string;
  /** Inclusive first message; fixed once the agent observes eligible new context. */
  start_sequence: string | null;
  /** Exclusive stored-history cutoff captured when joining the conversation. */
  start_after_sequence: string | null;
}

export interface Schedule {
  id: string;
  revision: number;
  due: number | null;
}

export interface Exchange extends Batch {
  revision: number;
  members: BatchMember[];
  complete: boolean;
  response_action?: 'reply' | 'note' | 'ignore';
  response_actions?: string[];
  native_recovery?: { cursor: number | null; matched_id: string | null };
}

export interface PrivateNote {
  id: string;
  agent: string;
  text: string;
  created_at: number;
}

export interface AgentProviderState {
  id: string;
  type: 'gpt' | 'gpt-api' | 'gpt-plan-local' | 'gpt-plan-cloud';
  target: string;
  remote_id: string | null;
  creation_key: string;
  configuration?: string;
  vault?: {
    id: string | null;
    creation_key: string;
    attached: boolean;
    credentials: Record<
      string,
      {
        id: string | null;
        creation_key: string;
        configuration: string;
      }
    >;
  };
}

export interface ConversationState {
  boundary: string | null;
  cursor: string | null;
  recovering: boolean;
  identity: string;
  label?: string;
}

export interface AgentRole {
  agent: string;
  role: RoleId;
  instructions: string;
}

type Table =
  | 'meta'
  | 'agents'
  | 'messages'
  | 'receipts'
  | 'schedules'
  | 'batches'
  | 'publications'
  | 'notes'
  | 'provider_sessions'
  | 'tombstones';

export type Fault = (point: 'before_commit' | 'after_commit') => void;

const owners = new Set<string>();
const appId = 0x4f435447;

interface SharedDatabase {
  db: DatabaseSync;
  path: string;
  references: number;
}

export interface ConversationStoreOptions {
  scope?: string;
  shared?: ConversationStore;
  bootstrap?: boolean;
  canMessageAgent?: (from: string, to: string) => boolean;
  agentAliases?: string[];
  messageRecipients?: (from: string) => string[];
  resolveMessageTarget?: (
    from: string,
    to: string,
  ) => PublicationDestination | undefined;
}

/** Durable state for one DM scope inside a shared Octagon database. */
export class ConversationStore {
  private db: DatabaseSync;
  private path: string;
  private database: SharedDatabase;
  private scope: string;
  private bootstrap: boolean;
  private claimed = false;
  private closed = false;
  private readonly canMessageAgent: (from: string, to: string) => boolean;
  private readonly agentAliases: string[];
  private readonly messageRecipients: (from: string) => string[];
  private readonly resolveMessageTarget: (
    from: string,
    to: string,
  ) => PublicationDestination | undefined;

  constructor(
    path: string,
    readonly config: OctagonConfig,
    private readonly now: () => number,
    private readonly fault?: Fault,
    readonly conversation?: Conversation,
    options: ConversationStoreOptions = {},
  ) {
    this.canMessageAgent =
      options.canMessageAgent ??
      ((from, to) => from !== to && this.config.agents[to] !== undefined);
    this.agentAliases = options.agentAliases ?? Object.keys(this.config.agents);
    this.messageRecipients =
      options.messageRecipients ??
      ((from) =>
        this.agentAliases
          .filter((to) => this.canMessageAgent(from, to))
          .map((to) => `@${to}`));
    this.resolveMessageTarget =
      options.resolveMessageTarget ??
      ((from, to) => {
        const agent = /^@[a-z][a-z0-9_]*$/.test(to) ? to.slice(1) : undefined;
        return agent && this.canMessageAgent(from, agent)
          ? { type: 'agent' as const, agent }
          : undefined;
      });
    this.scope = options.scope ?? conversation?.id ?? 'ledger';
    this.bootstrap = options.bootstrap ?? false;
    if (this.scope.includes('|')) throw new Error('Invalid conversation scope');
    if (options.shared) {
      if (options.shared.closed)
        throw new Error('Shared Octagon database is closed');
      this.database = options.shared.database;
      this.database.references++;
      this.path = this.database.path;
      this.db = this.database.db;
    } else {
      if (path !== ':memory:')
        mkdirSync(dirname(resolve(path)), { recursive: true });
      this.path =
        path === ':memory:'
          ? randomUUID()
          : resolve(
              realpathSync(dirname(resolve(path))),
              path.split('/').pop()!,
            );
      if (owners.has(this.path))
        throw new Error('Octagon database already has an owner');
      owners.add(this.path);
      let db: DatabaseSync;
      try {
        db = new DatabaseSync(path);
      } catch (error) {
        owners.delete(this.path);
        throw error;
      }
      this.database = { db, path: this.path, references: 1 };
      this.db = db;
    }
    try {
      if (!options.shared)
        this.db.exec('PRAGMA busy_timeout=100; PRAGMA locking_mode=EXCLUSIVE;');
      this.db.exec('PRAGMA foreign_keys=ON;');
      const application = (
        this.db.prepare('PRAGMA application_id').get() as {
          application_id: number;
        }
      ).application_id;
      const tables = this.db
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .all();
      if (
        (application && application !== appId) ||
        (!application && tables.length)
      )
        throw new Error('Not an Octagon database; explicit migration required');
      const version = (
        this.db.prepare('PRAGMA user_version').get() as { user_version: number }
      ).user_version;
      if (application && version !== 7)
        throw new Error(
          'Legacy Octagon databases are not compatible with the work-coordination schema',
        );
      if (!options.shared)
        this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
      const roster = Object.entries(config.agents)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([id, agent]) => {
          const target = `${agent.agent.type}:${agent.agent.id}`;
          return [id, target, agent.account];
        });
      const identity = JSON.stringify({
        conversation: conversation ?? null,
        agents: roster,
      });
      this.tx(() => {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS meta (id TEXT PRIMARY KEY, data TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS agents (id TEXT PRIMARY KEY, data TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, data TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, data TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS schedules (id TEXT PRIMARY KEY, data TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS batches (id TEXT PRIMARY KEY, data TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS publications (id TEXT PRIMARY KEY, data TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, data TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS provider_sessions (id TEXT PRIMARY KEY, data TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS tombstones (id TEXT PRIMARY KEY, data TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS requests (account TEXT NOT NULL, at INTEGER NOT NULL, history INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS role_templates (
            id TEXT PRIMARY KEY,
            instructions TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS agent_roles (
            agent TEXT PRIMARY KEY,
            role_id TEXT NOT NULL REFERENCES role_templates(id) ON DELETE RESTRICT
          );
          CREATE INDEX IF NOT EXISTS request_window ON requests(account,at);
          CREATE INDEX IF NOT EXISTS receipt_agent ON receipts(substr(id,1,instr(id,'|')-1),json_extract(data,'$.agent'));
          CREATE UNIQUE INDEX IF NOT EXISTS active_exchange ON batches(substr(id,1,instr(id,'|')-1),json_extract(data,'$.bridge_id'))
            WHERE json_extract(data,'$.complete')=0;
        `);
        this.syncRolesInTransaction(config);
        const existing = this.get<ConversationState>('meta', 'state');
        const previous: {
          conversation: Conversation | null;
          agents: string[][];
        } | null = existing ? JSON.parse(existing.identity) : null;
        if (
          previous &&
          !compatibleConversationIdentity(
            previous.conversation,
            conversation ?? null,
          )
        )
          throw new Error(
            `Conversation identity changed in ${this.scope}; explicit migration required`,
          );
        const changedAgent = previous?.agents.find(
          (old) =>
            !roster.some(
              (current) =>
                current[0] === old[0] &&
                current[2] === old[2] &&
                (current[1] === old[1] ||
                  ['gpt', 'gpt-api', 'gpt-plan-local'].some(
                    (type) =>
                      current[1].startsWith(`${type}:`) &&
                      old[1].startsWith(`${type}:`),
                  )),
            ),
        );
        if (changedAgent)
          throw new Error(
            `Agent ${changedAgent[0]} was removed or its provider/account identity changed in ${this.scope}; explicit migration required`,
          );
        const known = new Set(previous?.agents.map(([id]) => id));
        const joiningAfter =
          existing && Object.keys(config.agents).some((id) => !known.has(id))
            ? this.latestSequence()
            : null;
        if (!existing)
          this.put('meta', 'state', {
            identity,
            boundary: null,
            cursor: null,
            recovering: false,
          } satisfies ConversationState);
        else {
          existing.identity = identity;
          this.put('meta', 'state', existing);
        }
        for (const id of Object.keys(config.agents)) {
          if (known.has(id)) {
            this.agent(id);
            this.schedule(id);
            continue;
          }
          this.put('agents', id, {
            id,
            start_sequence: null,
            start_after_sequence: joiningAfter,
          } satisfies AgentState);
          this.put('schedules', id, {
            id,
            revision: 0,
            due: null,
          } satisfies Schedule);
        }
        for (const table of ['batches', 'publications'] as const)
          for (const operation of this.all<Exchange | Publication>(table))
            if (operation.state === 'in_flight') {
              operation.state = 'uncertain';
              this.put(table, operation.id, operation);
            }
        this.db.exec(
          'PRAGMA application_id=1329812551; PRAGMA user_version=7;',
        );
      });
    } catch (error) {
      this.database.references--;
      if (!this.database.references) {
        this.db.close();
        owners.delete(this.path);
      }
      throw error;
    }
  }

  private get<T>(table: Table, id: string): T | undefined {
    const row = this.db
      .prepare(`SELECT data FROM ${table} WHERE id=?`)
      .get(this.storageId(id)) as { data: string } | undefined;
    return row ? (JSON.parse(row.data) as T) : undefined;
  }

  private all<T>(table: Table): T[] {
    const prefix = this.storageId('');
    return this.db
      .prepare(`SELECT data FROM ${table} WHERE substr(id,1,?)=?`)
      .all(prefix.length, prefix)
      .map((row) => JSON.parse(row.data as string) as T);
  }

  private storageId(id: string): string {
    return `${this.scope}|${id}`;
  }

  private put(table: Table, id: string, data: unknown): void {
    this.db
      .prepare(
        `INSERT INTO ${table}(id,data) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data`,
      )
      .run(this.storageId(id), JSON.stringify(data));
  }

  private remove(table: Table, id: string): void {
    this.db.prepare(`DELETE FROM ${table} WHERE id=?`).run(this.storageId(id));
  }

  private tx<T>(body: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    let committed = false;
    try {
      const result = body();
      this.fault?.('before_commit');
      this.db.exec('COMMIT');
      committed = true;
      this.fault?.('after_commit');
      return result;
    } catch (error) {
      if (!committed) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private syncRolesInTransaction(config: OctagonConfig): void {
    const template = this.db.prepare(
      `INSERT INTO role_templates(id,instructions) VALUES(?,?)
       ON CONFLICT(id) DO UPDATE SET instructions=excluded.instructions`,
    );
    for (const id of roleIds) template.run(id, roleTemplates[id]);
    const assignment = this.db.prepare(
      `INSERT INTO agent_roles(agent,role_id) VALUES(?,?)
       ON CONFLICT(agent) DO UPDATE SET role_id=excluded.role_id`,
    );
    for (const [agent, settings] of Object.entries(config.agents))
      assignment.run(agent, settings.role);
  }

  /** Seed bundled templates and make configuration the current assignment. */
  syncRoles(config: OctagonConfig = this.config): void {
    this.tx(() => this.syncRolesInTransaction(config));
  }

  role(agent: string): AgentRole {
    const row = this.db
      .prepare(
        `SELECT agent_roles.agent AS agent, role_templates.id AS role,
                role_templates.instructions AS instructions
         FROM agent_roles
         JOIN role_templates ON role_templates.id=agent_roles.role_id
         WHERE agent_roles.agent=?`,
      )
      .get(agent) as AgentRole | undefined;
    if (!row) throw new Error(`Missing role assignment for agent ${agent}`);
    return row;
  }

  roleInstructions(agent: string): string {
    return this.role(agent).instructions;
  }

  state(): ConversationState {
    return this.get<ConversationState>('meta', 'state')!;
  }

  registerConversations(routes: string[]): void {
    this.tx(() => {
      const previous = this.get<string[]>('meta', 'conversations') ?? [];
      if (previous.some((route) => !routes.includes(route)))
        throw new Error(
          'Conversation removal requires explicit migration; retain its registration until pending work is resolved',
        );
      this.put('meta', 'conversations', routes);
    });
  }

  registeredConversations(): string[] {
    return [...(this.get<string[]>('meta', 'conversations') ?? [])];
  }

  agent(id: string): AgentState {
    const value = this.get<AgentState>('agents', id);
    if (!value) throw new Error('Missing agent state');
    return value;
  }

  schedule(agent: string): Schedule {
    const value = this.get<Schedule>('schedules', agent);
    if (!value) throw new Error('Unknown agent');
    return value;
  }

  private latestSequence(): string | null {
    const state = this.state();
    let latest: string | null = null;
    const sequences = [
      ...this.all<Message>('messages').map((message) => message.sequence),
      ...this.all<Tombstone>('tombstones').map(
        (tombstone) => tombstone.sequence,
      ),
    ];
    for (const sequence of [state.boundary, state.cursor, ...sequences])
      if (
        sequence !== null &&
        (latest === null || BigInt(sequence) > BigInt(latest))
      )
        latest = sequence;
    return latest;
  }

  privateNotes(agent: string): PrivateNote[] {
    if (!this.config.agents[agent]) throw new Error('Unknown agent');
    return this.all<PrivateNote>('notes')
      .filter((note) => note.agent === agent)
      .sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id));
  }

  agentMessageTargets(agent: string): string[] {
    return this.messageRecipients(agent);
  }

  auditProviderState(
    id: string,
    type: 'gpt' | 'gpt-api' | 'gpt-plan-local' | 'gpt-plan-cloud',
    target: string,
    configuredId?: string,
  ): AgentProviderState {
    return this.tx(() => {
      const existing = this.get<AgentProviderState>('provider_sessions', id);
      const duplicate = configuredId
        ? this.all<AgentProviderState>('provider_sessions').find(
            (entry) => entry.id !== id && entry.remote_id === configuredId,
          )
        : undefined;
      if (duplicate) throw new Error('Duplicate provider session identity');
      if (!existing) {
        const created: AgentProviderState = {
          id,
          type,
          target,
          remote_id: configuredId ?? null,
          creation_key: randomUUID(),
        };
        this.put('provider_sessions', id, created);
        return created;
      }
      if (
        existing.type !== type ||
        (existing.target !== target &&
          !['gpt', 'gpt-api', 'gpt-plan-local'].includes(type))
      )
        throw new Error(
          'Agent provider identity changed; explicit migration required',
        );
      if (
        configuredId !== undefined &&
        existing.remote_id !== null &&
        configuredId !== existing.remote_id
      )
        throw new Error(
          'Configured provider session differs from durable state',
        );
      if (existing.remote_id === null && configuredId !== undefined) {
        existing.remote_id = configuredId;
        this.put('provider_sessions', id, existing);
      }
      return existing;
    });
  }

  /** Record the model selected for this provider's next turn. */
  saveProviderTarget(id: string, target: string): AgentProviderState {
    if (!target) throw new Error('Provider target must be nonempty');
    return this.tx(() => {
      const state = this.get<AgentProviderState>('provider_sessions', id);
      if (!state || !['gpt', 'gpt-api', 'gpt-plan-local'].includes(state.type))
        throw new Error('Agent provider model is not mutable');
      state.target = target;
      this.put('provider_sessions', id, state);
      return state;
    });
  }

  saveProviderState(id: string, remoteId: string): AgentProviderState {
    if (!remoteId) throw new Error('Provider returned an empty session ID');
    return this.tx(() => {
      const state = this.get<AgentProviderState>('provider_sessions', id);
      if (!state) throw new Error('Agent provider state was not audited');
      if (state.remote_id !== null && state.remote_id !== remoteId)
        throw new Error('Conflicting provider session identity');
      const duplicate = this.all<AgentProviderState>('provider_sessions').find(
        (entry) => entry.id !== id && entry.remote_id === remoteId,
      );
      if (duplicate) throw new Error('Duplicate provider session identity');
      state.remote_id = remoteId;
      this.put('provider_sessions', id, state);
      return state;
    });
  }

  saveProviderConfiguration(
    id: string,
    configuration: string,
  ): AgentProviderState {
    return this.tx(() => {
      const state = this.get<AgentProviderState>('provider_sessions', id);
      if (!state) throw new Error('Agent provider state was not audited');
      state.configuration = configuration;
      this.put('provider_sessions', id, state);
      return state;
    });
  }

  auditProviderSecrets(
    id: string,
    configured: Record<string, { expose_as: string; allowed_hosts: string[] }>,
  ): AgentProviderState {
    return this.tx(() => {
      const state = this.get<AgentProviderState>('provider_sessions', id);
      if (!state) throw new Error('Agent provider state was not audited');
      if (!Object.keys(configured).length && !state.vault) return state;
      state.vault ??= {
        id: null,
        creation_key: randomUUID(),
        attached: false,
        credentials: {},
      };
      for (const [alias, secret] of Object.entries(configured)) {
        const configuration = JSON.stringify({
          expose_as: secret.expose_as,
          allowed_hosts: secret.allowed_hosts,
        });
        const existing = state.vault.credentials[alias];
        if (existing && existing.configuration !== configuration)
          throw new Error(
            `Provider secret ${alias} changed; use a new secret alias or explicitly migrate it`,
          );
        state.vault.credentials[alias] ??= {
          id: null,
          creation_key: randomUUID(),
          configuration,
        };
      }
      this.put('provider_sessions', id, state);
      return state;
    });
  }

  saveProviderVault(id: string, vaultId: string): AgentProviderState {
    if (!vaultId) throw new Error('Provider returned an empty vault ID');
    return this.tx(() => {
      const state = this.get<AgentProviderState>('provider_sessions', id);
      if (!state?.vault) throw new Error('Provider vault was not audited');
      if (state.vault.id !== null && state.vault.id !== vaultId)
        throw new Error('Conflicting provider vault identity');
      state.vault.id = vaultId;
      this.put('provider_sessions', id, state);
      return state;
    });
  }

  saveProviderCredential(
    id: string,
    alias: string,
    credentialId: string,
  ): AgentProviderState {
    if (!credentialId)
      throw new Error('Provider returned an empty credential ID');
    return this.tx(() => {
      const state = this.get<AgentProviderState>('provider_sessions', id);
      const credential = state?.vault?.credentials[alias];
      if (!state?.vault || !credential)
        throw new Error('Provider credential was not audited');
      if (credential.id !== null && credential.id !== credentialId)
        throw new Error('Conflicting provider credential identity');
      credential.id = credentialId;
      this.put('provider_sessions', id, state);
      return state;
    });
  }

  saveProviderVaultAttachment(
    id: string,
    attached: boolean,
  ): AgentProviderState {
    return this.tx(() => {
      const state = this.get<AgentProviderState>('provider_sessions', id);
      if (!state?.vault) throw new Error('Provider vault was not audited');
      state.vault.attached = attached;
      this.put('provider_sessions', id, state);
      return state;
    });
  }

  providerState(id: string): AgentProviderState | undefined {
    return this.get<AgentProviderState>('provider_sessions', id);
  }

  claim(): () => void {
    if (this.claimed) throw new Error('Conversation already has a runtime');
    this.claimed = true;
    return () => {
      this.claimed = false;
    };
  }

  close(): void {
    if (this.closed) return;
    if (this.claimed)
      throw new Error('Stop the runtime before closing its database');
    this.closed = true;
    this.database.references--;
    if (!this.database.references) {
      this.db.close();
      owners.delete(this.path);
    }
  }

  setConversationLabel(label: string): void {
    this.tx(() => {
      const state = this.state();
      state.label = label;
      this.put('meta', 'state', state);
    });
  }

  private receiptId(agent: string, message: string): string {
    return `${agent}:${message}`;
  }

  private eligible(event: HubMessage): boolean {
    if (!this.conversation || event.conversation_id !== this.conversation.id)
      return false;
    const participant = this.conversation.participants.find(
      (candidate) => candidate.id === event.author.id,
    );
    if (!participant && this.conversation.kind === 'direct') return false;
    if (
      !participant &&
      (event.author.kind !== 'human' ||
        event.author.address?.protocol !== this.conversation.hub.protocol)
    )
      return false;
    if (
      !event.id ||
      !/^\d+$/.test(event.sequence) ||
      event.source.protocol !== this.conversation.hub.protocol ||
      !event.source.id ||
      !event.author.id ||
      (participant !== undefined &&
        (event.author.kind !== participant.kind ||
          event.author.address?.protocol !== participant.address?.protocol ||
          event.author.address?.id !== participant.address?.id)) ||
      typeof event.author.display_name !== 'string' ||
      typeof event.text !== 'string' ||
      !Number.isFinite(event.timestamp) ||
      Math.abs(event.timestamp) > 8.64e15 ||
      (event.wake_agents !== undefined &&
        (!Array.isArray(event.wake_agents) ||
          new Set(event.wake_agents).size !== event.wake_agents.length ||
          event.wake_agents.some((agent) => !this.config.agents[agent]))) ||
      !Number.isSafeInteger(event.revision) ||
      event.revision < 0 ||
      event.revision > 8.64e15
    )
      throw new Error('Invalid hub message');
    return true;
  }

  /** Recovery and live observations use the same normalized deduplication keys. */
  observe(event: HubMessage): 'ignored' | 'duplicate' | 'edited' | 'created' {
    if (!this.eligible(event)) return 'ignored';
    return this.tx(() => this.observeInside(event));
  }

  /** Idempotently accept one durable message from another registered agent. */
  receiveAgentMessage(
    id: string,
    authorId: string,
    text: string,
    timestamp: number,
  ): 'duplicate' | 'created' {
    const conversation = this.conversation;
    if (!conversation || conversation.hub.protocol !== 'octagon')
      throw new Error('Agent messages require an internal conversation');
    const author = conversation.participants.find(
      (participant) =>
        participant.id === authorId && participant.kind === 'agent',
    );
    if (!author || !id || !text)
      throw new Error('Invalid internal agent message');
    return this.tx(() => {
      const existing = this.get<Message>('messages', id);
      if (existing) {
        if (
          existing.author.id !== authorId ||
          existing.text !== text ||
          existing.conversation_id !== conversation.id
        )
          throw new Error('Internal agent message identity changed');
        return 'duplicate';
      }
      const latest = this.latestSequence();
      const sequence = String((latest === null ? 0n : BigInt(latest)) + 1n);
      const result = this.observeInside({
        id,
        sequence,
        conversation_id: conversation.id,
        author,
        text,
        timestamp,
        revision: 0,
        source: { protocol: 'octagon', id },
      });
      if (result !== 'created')
        throw new Error('Internal agent message was not created');
      return result;
    });
  }

  hasAgentMessage(id: string, authorId: string, text: string): boolean {
    const message = this.get<Message>('messages', id);
    if (!message) return false;
    if (
      message.author.id !== authorId ||
      message.text !== text ||
      message.conversation_id !== this.conversation?.id
    )
      throw new Error('Internal agent message identity changed');
    return true;
  }

  hasAgentContact(authorId: string): boolean {
    return this.all<Message>('messages').some(
      (message) =>
        message.author.kind === 'agent' && message.author.id === authorId,
    );
  }

  expectOwnMessage(nonce: string, agent: string): void {
    if (!nonce || !this.config.agents[agent])
      throw new Error('Invalid expected agent message');
    this.tx(() => this.put('meta', `expected:${nonce}`, agent));
  }

  private observeInside(
    event: HubMessage,
  ): 'ignored' | 'duplicate' | 'edited' | 'created' {
    const ownAgent =
      event.author.kind === 'agent' ? event.author.id : undefined;
    let knownTo: string | null = null;
    if (ownAgent && event.nonce) {
      const expected = this.get<string>('meta', `expected:${event.nonce}`);
      if (expected === ownAgent) {
        knownTo = ownAgent;
        this.remove('meta', `expected:${event.nonce}`);
      }
      const publication = this.all<Publication>('publications').find(
        (entry) => !entry.destination && entry.nonce === event.nonce,
      );
      if (
        !knownTo &&
        publication &&
        this.exchange(publication.batch_id).bridge_id === ownAgent &&
        publication.attempts > 0 &&
        publication.content === event.text
      ) {
        this.confirmPublicationInside(
          publication.id,
          event.id,
          event.source.id,
        );
        knownTo = ownAgent;
      }
    }
    const state = this.state();
    if (this.get('tombstones', event.id)) return 'duplicate';
    const existing = this.get<Message>('messages', event.id);
    if (existing) {
      if (existing.deleted) return 'duplicate';
      if (event.revision <= existing.revision) {
        if (knownTo && existing.known_to !== knownTo)
          this.acknowledgeOwnMessage(existing.id, knownTo);
        return 'duplicate';
      }
      if (
        existing.sequence !== event.sequence ||
        existing.author.id !== event.author.id ||
        existing.source.protocol !== event.source.protocol ||
        existing.source.id !== event.source.id
      )
        throw new Error('Hub message identity changed during edit');
      existing.revision = event.revision;
      existing.text = event.text;
      existing.author = event.author;
      existing.versions[String(existing.revision)] = {
        text: event.text,
        display_name: event.author.display_name,
      };
      this.put('messages', event.id, existing);
      for (const agent of Object.keys(this.config.agents)) {
        const receipt = this.get<Receipt>(
          'receipts',
          this.receiptId(agent, event.id),
        );
        if (receipt && !receipt.attempted && !receipt.delivered) {
          receipt.version = existing.revision;
          this.put('receipts', this.receiptId(agent, event.id), receipt);
        }
      }
      return 'edited';
    }
    if (state.boundary && BigInt(event.sequence) < BigInt(state.boundary))
      return 'ignored';
    if (!state.boundary) {
      state.boundary = event.sequence;
      this.put('meta', 'state', state);
    }
    const message: Message = {
      ...event,
      versions: {
        [event.revision]: {
          text: event.text,
          display_name: event.author.display_name,
        },
      },
      deleted: false,
      activated: false,
      observed_at: state.recovering ? event.timestamp : this.now(),
      known_to: knownTo,
    };
    this.put('messages', event.id, message);
    this.ensureReceipts(message, state.recovering);
    if (!state.recovering) this.activate(message);
    return 'created';
  }

  private ensureReceipts(message: Message, recovering: boolean): void {
    for (const agent of Object.keys(this.config.agents)) {
      const key = this.receiptId(agent, message.id);
      if (this.get<Receipt>('receipts', key)) continue;
      const state = this.agent(agent);
      if (state.start_sequence !== null) {
        if (BigInt(message.sequence) < BigInt(state.start_sequence)) continue;
      } else {
        if (recovering) continue;
        if (
          state.start_after_sequence !== null &&
          BigInt(message.sequence) <= BigInt(state.start_after_sequence)
        )
          continue;
        state.start_sequence = message.sequence;
        this.put('agents', agent, state);
      }
      this.put('receipts', key, {
        agent,
        message: message.id,
        version: message.revision,
        offset: agent === message.known_to ? message.text.length : 0,
        attempted: agent === message.known_to,
        delivered: agent === message.known_to,
      } satisfies Receipt);
    }
  }

  private activate(message: Message): void {
    if (message.activated) return;
    const wakeAgents = message.wake_agents ?? Object.keys(this.config.agents);
    for (const agent of Object.keys(this.config.agents)) {
      if (!wakeAgents.includes(agent)) continue;
      if (!this.get<Receipt>('receipts', this.receiptId(agent, message.id)))
        continue;
      if (message.known_to === agent) continue;
      const schedule = this.schedule(agent);
      if (message.author.kind === 'agent' && message.author.id === agent)
        message.authorActivation = {
          revision: schedule.revision + 1,
          previous: { revision: schedule.revision, due: schedule.due },
        };
      schedule.revision++;
      schedule.due = message.observed_at + this.config.dm_delay_seconds * 1000;
      this.put('schedules', agent, schedule);
    }
    message.activated = true;
    this.put('messages', message.id, message);
  }

  deleteMessage(reference: HubMessageReference): void {
    if (reference.conversation_id !== this.conversation?.id) return;
    this.tx(() => {
      const message = this.get<Message>('messages', reference.id);
      if (message) {
        message.deleted = true;
        this.put('messages', reference.id, message);
      } else this.put('tombstones', reference.id, reference);
    });
  }

  beginRecovery(): void {
    this.tx(() => {
      const state = this.state();
      state.recovering = true;
      this.put('meta', 'state', state);
    });
  }

  /** Caller stages oldest-first when establishing a brand-new boundary. */
  completeRecovery(cursor: string | null): void {
    this.tx(() => {
      const state = this.state();
      state.recovering = false;
      state.cursor = cursor;
      this.put('meta', 'state', state);
      for (const message of this.all<Message>('messages').sort(bySequence)) {
        this.ensureReceipts(message, false);
        this.activate(message);
      }
    });
  }

  pending(agent: string): StoredMessage[] {
    const result: StoredMessage[] = [];
    for (const receipt of this.all<Receipt>('receipts')) {
      if (receipt.agent !== agent || receipt.delivered) continue;
      const message = this.get<Message>('messages', receipt.message)!;
      if (message.deleted && !receipt.attempted) continue;
      const version = message.versions[String(receipt.version)];
      result.push({
        bridge_id: agent,
        id: message.id,
        author_id: message.author.id,
        speaker: version.display_name,
        content: version.text,
        timestamp: message.timestamp,
        version: receipt.version,
        observed_version: message.revision,
        offset: receipt.offset,
        state: 'pending',
      });
    }
    const sequence = new Map(
      this.all<Message>('messages').map((message) => [
        message.id,
        message.sequence,
      ]),
    );
    return result.sort((a, b) =>
      compareSequence(sequence.get(a.id)!, sequence.get(b.id)!),
    );
  }

  counts(agent: string): { cached: number; pending: number } {
    return {
      cached: this.all<Message>('messages').length,
      pending: this.pending(agent).length,
    };
  }

  active(agent: string): Exchange | undefined {
    return this.all<Exchange>('batches').find(
      (batch) => batch.bridge_id === agent && !batch.complete,
    );
  }

  exchange(id: string): Exchange {
    return this.get<Exchange>('batches', id)!;
  }

  /** Persist a provider acceptance ID before waiting for long-running work. */
  saveAgentNativeId(id: string, nativeId: string): void {
    if (!nativeId) throw new Error('Provider returned an empty operation ID');
    this.tx(() => {
      const operation = this.exchange(id);
      if (!operation) throw new Error('Unknown exchange');
      if (!['in_flight', 'uncertain'].includes(operation.state))
        throw new Error('Exchange is not awaiting a provider outcome');
      if (operation.native_id && operation.native_id !== nativeId)
        throw new Error('Conflicting provider operation identity');
      operation.native_id = nativeId;
      this.put('batches', id, operation);
    });
  }

  nativeRecovery(id: string): {
    cursor: number | null;
    matched_id: string | null;
  } {
    const operation = this.exchange(id);
    if (!operation) throw new Error('Unknown exchange');
    return operation.native_recovery ?? { cursor: null, matched_id: null };
  }

  saveNativeRecovery(
    id: string,
    cursor: number | null,
    matchedId: string | null,
  ): void {
    this.tx(() => {
      const operation = this.exchange(id);
      if (!operation) throw new Error('Unknown exchange');
      operation.native_recovery = { cursor, matched_id: matchedId };
      this.put('batches', id, operation);
    });
  }

  publication(id: string): Publication {
    return this.get<Publication>('publications', id)!;
  }

  publicationReceipt(nonce: string): string | undefined {
    return (
      this.all<Publication>('publications').find(
        (publication) =>
          !publication.destination &&
          publication.nonce === nonce &&
          publication.state === 'confirmed',
      )?.remote_id ?? undefined
    );
  }

  nextPublication(batch: string): Publication | undefined {
    return this.all<Publication>('publications')
      .filter(
        (publication) =>
          publication.batch_id === batch && publication.state !== 'confirmed',
      )
      .sort((a, b) => a.position - b.position)[0];
  }

  nextDue(agent: string): number | null {
    const active = this.active(agent);
    if (active) {
      const operation =
        active.state === 'confirmed' ? this.nextPublication(active.id) : active;
      return !operation || operation.state === 'blocked'
        ? null
        : operation.retry_at;
    }
    if (this.state().recovering) return null;
    return this.schedule(agent).due;
  }

  prepare(agent: string): Exchange | undefined {
    const active = this.active(agent);
    if (active) return active;
    if (this.state().recovering) return;
    const due = this.nextDue(agent);
    if (due === null || due > this.now()) return;
    return this.tx(() => {
      const pending = this.pending(agent);
      if (!pending.length)
        throw new Error('Cannot prepare a DM exchange without messages');
      const schedule = this.schedule(agent);
      const id = randomUUID();
      const state = this.state();
      const bootstrapId = `ledger|bootstrap:${agent}`;
      const firstTurn =
        this.bootstrap &&
        !this.db.prepare('SELECT 1 FROM meta WHERE id=?').get(bootstrapId);
      const system = firstTurn
        ? {
            source: `octagon:bootstrap:${agent}`,
            text: `${this.roleInstructions(agent)}\n\n${bootstrapInstructions}`,
          }
        : undefined;
      const assembled = assembleDMBatch(
        id,
        this.conversation!.id,
        state.label ??
          (this.conversation!.kind === 'room'
            ? this.conversation!.name
            : this.conversation!.participants.find(
                (participant) => participant.id !== agent,
              )!.display_name),
        pending,
        this.config.delivery.max_chars,
        false,
        this.agentMessageTargets(agent),
        this.conversation!.kind === 'room' ? 'room' : 'dm',
        system,
      );
      const operation: Exchange = {
        id,
        bridge_id: agent,
        payload: assembled.payload,
        members: assembled.members,
        state: 'prepared',
        attempts: 0,
        checks: 0,
        retry_at: 0,
        error: null,
        reply: null,
        native_id: null,
        created_at: this.now(),
        revision: schedule.revision,
        complete: false,
      };
      this.put('batches', id, operation);
      if (firstTurn)
        this.db
          .prepare('INSERT INTO meta(id,data) VALUES(?,?)')
          .run(bootstrapId, JSON.stringify({ batch: id }));
      return operation;
    });
  }

  begin(kind: 'batches' | 'publications', id: string): void {
    this.tx(() => {
      const operation = this.get<Exchange | Publication>(kind, id)!;
      if (operation.state !== 'prepared')
        throw new Error('Operation is not ready to send');
      operation.state = 'in_flight';
      operation.attempts++;
      this.put(kind, id, operation);
      if (kind === 'batches')
        for (const member of (operation as Exchange).members) {
          const key = this.receiptId(
            (operation as Exchange).bridge_id,
            member.messageId,
          );
          const receipt = this.get<Receipt>('receipts', key)!;
          receipt.version = member.version;
          receipt.attempted = true;
          this.put('receipts', key, receipt);
        }
    });
  }

  defer(
    kind: 'batches' | 'publications',
    id: string,
    state: 'prepared' | 'uncertain' | 'blocked',
    at: number,
    error: string,
    check = false,
  ): void {
    this.tx(() => {
      const operation = this.get<Exchange | Publication>(kind, id)!;
      if (operation.state === 'confirmed') return;
      operation.state = state;
      operation.retry_at = at;
      operation.error = error;
      if (check) operation.checks++;
      this.put(kind, id, operation);
    });
  }

  private parseResponse(operation: Exchange, text: string): DMResponse {
    let response: DMResponse;
    try {
      response = parseDMResponse(text);
    } catch {
      const agent = this.config.agents[operation.bridge_id];
      if (this.config.accounts[agent.account].provider === 'kindroid')
        return { actions: [{ action: 'reply', text }] };
      throw new PermanentFailure('Invalid DM response protocol');
    }
    for (const action of response.actions)
      if (
        action.action === 'message' &&
        !this.resolveMessageTarget(operation.bridge_id, action.to)
      )
        throw new PermanentFailure('Message target is not permitted');
    return response;
  }

  confirmAgent(id: string, reply: AgentReply): void {
    const current = this.exchange(id);
    if (current.state === 'confirmed') return;
    const response = this.parseResponse(current, reply.text);
    this.tx(() => {
      const operation = this.exchange(id);
      if (operation.state === 'confirmed') return;
      operation.state = 'confirmed';
      operation.reply = reply.text;
      operation.native_id = reply.nativeId ?? null;
      operation.error = null;
      operation.response_actions = response.actions.map((action) =>
        action.action === 'message'
          ? `${action.action}:${action.to}`
          : action.action,
      );
      for (const member of operation.members) {
        const key = this.receiptId(operation.bridge_id, member.messageId);
        const receipt = this.get<Receipt>('receipts', key)!;
        const source = this.get<Message>('messages', member.messageId)!
          .versions[String(member.version)].text;
        receipt.version = member.version;
        receipt.offset = member.end;
        receipt.delivered = member.end === source.length;
        this.put('receipts', key, receipt);
      }
      this.put('batches', id, operation);
      let position = 0;
      for (const [index, action] of response.actions.entries()) {
        if (action.action === 'note')
          this.put('notes', `${id}:${index}`, {
            id: `${id}:${index}`,
            agent: operation.bridge_id,
            text: action.text,
            created_at: this.now(),
          } satisfies PrivateNote);
        else position = this.preparePublications(operation, action, position);
      }
      if (!this.nextPublication(operation.id)) this.complete(operation);
    });
  }

  private preparePublications(
    operation: Exchange,
    action: Extract<DMAction, { action: 'reply' | 'message' }>,
    position: number,
  ): number {
    const text = action.text;
    const destination =
      action.action === 'message'
        ? this.resolveMessageTarget(operation.bridge_id, action.to)
        : undefined;
    if (action.action === 'message' && !destination)
      throw new PermanentFailure('Message target is not permitted');
    const allowed = new Set(
      this.all<Message>('messages')
        .map((message) => message.author.address?.id)
        .filter((id): id is string => id !== undefined),
    );
    const users = [
      ...new Set([...text.matchAll(/<@!?(\d+)>/g)].map((match) => match[1])),
    ]
      .filter((id) => allowed.has(id))
      .slice(0, 100);
    for (const content of splitReply(text)) {
      const publication: Publication = {
        id: randomUUID(),
        batch_id: operation.id,
        position,
        content,
        nonce: randomUUID().replace(/-/g, '').slice(0, 25),
        mention_ids: action.action === 'reply' ? users : [],
        ...(destination ? { destination } : {}),
        state: 'prepared',
        attempts: 0,
        checks: 0,
        retry_at: 0,
        error: null,
        remote_id: null,
      };
      this.put('publications', publication.id, publication);
      position++;
    }
    return position;
  }

  private complete(operation: Exchange): void {
    if (operation.complete) return;
    const schedule = this.schedule(operation.bridge_id);
    if (schedule.revision === operation.revision)
      schedule.due = this.pending(operation.bridge_id).length
        ? this.now()
        : null;
    this.put('schedules', operation.bridge_id, schedule);
    operation.complete = true;
    this.put('batches', operation.id, operation);
  }

  private acknowledgeOwnMessage(messageId: string, agent: string): void {
    const message = this.get<Message>('messages', messageId);
    if (!message || message.known_to === agent) return;
    if (message.author.kind !== 'agent' || message.author.id !== agent)
      throw new Error('Publication receipt belongs to a different author');
    message.known_to = agent;
    const key = this.receiptId(agent, messageId);
    const receipt = this.get<Receipt>('receipts', key);
    if (receipt) {
      receipt.delivered = true;
      receipt.attempted = true;
      receipt.offset = message.versions[String(receipt.version)].text.length;
      this.put('receipts', key, receipt);
    }
    const schedule = this.schedule(agent);
    if (message.authorActivation?.revision === schedule.revision) {
      Object.assign(schedule, message.authorActivation.previous);
      this.put('schedules', agent, schedule);
    }
    this.put('messages', messageId, message);
  }

  private confirmPublicationInside(
    id: string,
    messageId: string | undefined,
    remoteId: string,
  ): void {
    const publication = this.publication(id);
    const operation = this.exchange(publication.batch_id);
    if (messageId) this.acknowledgeOwnMessage(messageId, operation.bridge_id);
    if (publication.state === 'confirmed') {
      if (publication.remote_id !== remoteId)
        throw new Error('Conflicting publication receipt');
      return;
    }
    publication.state = 'confirmed';
    publication.remote_id = remoteId;
    publication.error = null;
    this.put('publications', id, publication);
    if (!this.nextPublication(operation.id)) this.complete(operation);
  }

  /**
   * A hub echo calls observe() first with its canonical message ID. The
   * transport receipt can then confirm scheduling without exposing hub IDs to
   * the rest of the store.
   */
  confirmPublication(id: string, remoteId: string): void {
    this.tx(() => this.confirmPublicationInside(id, undefined, remoteId));
  }

  cooldown(account: string, at: number): void {
    this.tx(() =>
      this.put(
        'meta',
        `cooldown:${account}`,
        Math.max(at, this.get<number>('meta', `cooldown:${account}`) ?? 0),
      ),
    );
  }

  cooldownUntil(account: string): number | null {
    const at = this.get<number>('meta', `cooldown:${account}`) ?? 0;
    return at > this.now() ? at : null;
  }

  /** Reservation is account-scoped and persisted before attempting HTTP. */
  reserve(account: string, history: boolean): number | null {
    return this.tx(() => {
      const now = this.now();
      const cooldown = this.get<number>('meta', `cooldown:${account}`) ?? 0;
      if (cooldown > now) return cooldown;
      this.db.prepare('DELETE FROM requests WHERE at<=?').run(now - 86400000);
      const recent = this.db
        .prepare('SELECT at FROM requests WHERE account=? AND at>? ORDER BY at')
        .all(account, now - 30000) as { at: number }[];
      const daily = this.db
        .prepare(
          'SELECT at FROM requests WHERE account=? AND history=1 ORDER BY at',
        )
        .all(account) as { at: number }[];
      const wait = Math.max(
        recent.length >= 10 ? recent[recent.length - 10].at + 30000 : 0,
        history && daily.length >= 600
          ? daily[daily.length - 600].at + 86400000
          : 0,
      );
      if (wait > now) return wait;
      this.db
        .prepare('INSERT INTO requests(account,at,history) VALUES(?,?,?)')
        .run(account, now, history ? 1 : 0);
      return null;
    });
  }

  /** Keep pending/in-flight source material even when that exceeds the soft cache limit. */
  prune(limit = 1000): number {
    return this.tx(() => {
      const messages = this.all<Message>('messages').sort(bySequence);
      let removed = 0;
      const active = new Set(
        this.all<Exchange>('batches')
          .filter((batch) => !batch.complete)
          .flatMap((batch) => batch.members.map((member) => member.messageId)),
      );
      for (const message of messages) {
        if (messages.length - removed <= limit) break;
        if (active.has(message.id)) continue;
        const receipts = Object.keys(this.config.agents)
          .map((agent) =>
            this.get<Receipt>('receipts', this.receiptId(agent, message.id)),
          )
          .filter((receipt): receipt is Receipt => receipt !== undefined);
        if (
          receipts.some(
            (receipt) =>
              !receipt.delivered && !(message.deleted && !receipt.attempted),
          )
        )
          continue;
        this.put('tombstones', message.id, {
          id: message.id,
          sequence: message.sequence,
          conversation_id: message.conversation_id,
        } satisfies Tombstone);
        this.remove('messages', message.id);
        for (const receipt of receipts)
          this.remove('receipts', this.receiptId(receipt.agent, message.id));
        removed++;
      }
      return removed;
    });
  }
}

function compareSequence(a: string, b: string): number {
  return BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0;
}

function bySequence(a: { sequence: string }, b: { sequence: string }): number {
  return compareSequence(a.sequence, b.sequence);
}
