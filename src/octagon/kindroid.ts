import { KindroidOptions, NativeKindroid } from '../native/kindroid';
import {
  AgentTransport,
  Batch,
  NativeReply,
  PermanentFailure,
  Reconciliation,
} from '../native/types';
import { RoomStore } from './store';

/** Used by OctagonRoom, which reserves the first HTTP request of each operation. */
export class OctagonKindroid implements AgentTransport {
  private readonly native: NativeKindroid;

  constructor(
    private readonly store: RoomStore,
    private readonly id: string,
    apiKey: string,
    options: Omit<KindroidOptions, 'firstRequestReserved'> = {},
    rateStore: Pick<RoomStore, 'reserve' | 'cooldown'> = store,
  ) {
    const kin = store.config.agents[id];
    if (!kin) throw new Error('Unknown Kin');
    this.native = new NativeKindroid(
      {
        reserveApiRequest: (now, history) => {
          const until = rateStore.reserve(kin.account, history);
          return until === null ? 0 : Math.max(1, until - now);
        },
        deferApiUntil: (until) => rateStore.cooldown(kin.account, until),
        nativeRecovery: (batch) => store.nativeRecovery(batch),
        saveNativeRecovery: (batch, cursor, matched) =>
          store.saveNativeRecovery(batch, cursor, matched),
      },
      apiKey,
      { ...options, firstRequestReserved: true },
    );
  }

  private check(kinId: string, batch: Batch): void {
    if (
      kinId !== this.store.config.agents[this.id].agent.id ||
      batch.bridge_id !== this.id
    )
      throw new PermanentFailure(
        'Kindroid identity does not match the exchange',
      );
  }

  async send(kinId: string, batch: Batch): Promise<NativeReply> {
    this.check(kinId, batch);
    return this.native.send(kinId, batch);
  }

  async reconcile(
    kinId: string,
    batch: Batch,
  ): Promise<Reconciliation<NativeReply>> {
    this.check(kinId, batch);
    return this.native.reconcile(kinId, batch);
  }
}
