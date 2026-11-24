import { AgentTransport } from '../native/types';
import { OctagonKindroid } from './kindroid';
import { OctagonOpenAI } from './openai';
import { ConversationStore } from './store';

export interface AgentBinding {
  provider: 'kindroid' | 'openai';
  agent: AgentTransport;
  reserve: (account: string, reconciliation: boolean) => number | null;
  cooldown: (account: string, at: number) => void;
}

export function createAgentBinding(
  store: ConversationStore,
  id: string,
  apiKey: string,
  options: {
    fetch?: typeof fetch;
    now: () => number;
    timeoutMs: number;
    signal: AbortSignal;
  },
  rateStore: Pick<
    ConversationStore,
    'reserve' | 'cooldown' | 'cooldownUntil'
  > = store,
): AgentBinding {
  const agent = store.config.agents[id];
  if (!agent) throw new Error('Unknown agent');
  const account = store.config.accounts[agent.account];
  if (account.provider === 'kindroid')
    return {
      provider: 'kindroid',
      agent: new OctagonKindroid(store, id, apiKey, options, rateStore),
      reserve: (name, reconciliation) =>
        rateStore.reserve(name, reconciliation),
      cooldown: (name, at) => rateStore.cooldown(name, at),
    };
  return {
    provider: 'openai',
    agent: new OctagonOpenAI(store, id, apiKey, options),
    reserve: (name) => rateStore.cooldownUntil(name),
    cooldown: (name, at) => rateStore.cooldown(name, at),
  };
}
