import { KindroidOptions, NativeKindroid } from '../native/kindroid';
import {
  AgentTransport,
  Batch,
  NativeReply,
  PermanentFailure,
  Reconciliation,
} from '../native/types';
import { ConversationStore } from './store';

/** Used by ConversationRuntime, which reserves the first HTTP request of each operation. */
export class OctagonKindroid implements AgentTransport {
  private readonly native: NativeKindroid;

  constructor(
    private readonly store: ConversationStore,
    private readonly id: string,
    apiKey: string,
    options: Omit<KindroidOptions, 'firstRequestReserved'> = {},
    rateStore: Pick<ConversationStore, 'reserve' | 'cooldown'> = store,
  ) {
    const agent = store.config.agents[id];
    if (!agent) throw new Error('Unknown agent');
    this.native = new NativeKindroid(
      {
        reserveApiRequest: (now, history) => {
          const until = rateStore.reserve(agent.account, history);
          return until === null ? 0 : Math.max(1, until - now);
        },
        deferApiUntil: (until) => rateStore.cooldown(agent.account, until),
        nativeRecovery: (batch) => store.nativeRecovery(batch),
        saveNativeRecovery: (batch, cursor, matched) =>
          store.saveNativeRecovery(batch, cursor, matched),
      },
      apiKey,
      { ...options, firstRequestReserved: true },
    );
  }

  private check(agentId: string, batch: Batch): void {
    if (
      agentId !== this.store.config.agents[this.id].agent.id ||
      batch.bridge_id !== this.id
    )
      throw new PermanentFailure(
        'Kindroid identity does not match the exchange',
      );
  }

  async send(agentId: string, batch: Batch): Promise<NativeReply> {
    this.check(agentId, batch);
    return this.native.send(agentId, batch);
  }

  async reconcile(
    agentId: string,
    batch: Batch,
  ): Promise<Reconciliation<NativeReply>> {
    this.check(agentId, batch);
    return this.native.reconcile(agentId, batch);
  }
}
