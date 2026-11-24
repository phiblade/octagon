import { AgentTransport } from '../native/types';
import { OctagonCodex } from './codex';
import { GptPlanPool, OctagonGptPlan } from './gpt-plan';
import { OctagonKindroid } from './kindroid';
import { OctagonOpenAI } from './openai';
import { ConversationStore } from './store';

export interface AgentBinding {
  provider: 'kindroid' | 'gpt' | 'gpt-api' | 'gpt-plan';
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
    gptPlan?: GptPlanPool;
  },
  rateStore: ConversationStore = store,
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
    provider: agent.agent.type,
    agent:
      agent.agent.type === 'gpt-plan'
        ? new OctagonGptPlan(
            store,
            id,
            options.gptPlan?.client(id) ??
              (() => {
                throw new Error('GPT plan pool is not configured');
              })(),
            options.timeoutMs,
            rateStore,
          )
        : agent.agent.type === 'gpt-api'
          ? new OctagonCodex(store, id, apiKey, options, rateStore)
          : new OctagonOpenAI(store, id, apiKey, options, rateStore),
    reserve: (name) => rateStore.cooldownUntil(name),
    cooldown: (name, at) => rateStore.cooldown(name, at),
  };
}
