import {
  AgentReply,
  AgentTransport,
  Batch,
  PermanentFailure,
  Reconciliation,
} from '../native/types';
import {
  createOpenAIClient,
  OpenAIClientOptions,
  openAIRequestSignal,
} from './openai-client';
import { ConversationStore } from './store';

export interface CodexOptions extends OpenAIClientOptions {
  /** Test seam; production constructs the public OpenAI client. */
  client?: ReturnType<typeof createOpenAIClient>;
}

/** Final-result-only adapter for a durable managed Codex session. */
export class OctagonCodex implements AgentTransport {
  private readonly client: ReturnType<typeof createOpenAIClient>;
  private readonly sessionId: string;

  constructor(
    private readonly store: ConversationStore,
    private readonly id: string,
    apiKey: string,
    private readonly options: CodexOptions = {},
    identityStore: ConversationStore = store,
  ) {
    const agent = store.config.agents[id];
    if (!agent || agent.agent.type !== 'gpt-api')
      throw new Error('GPT API transport requires a gpt-api agent');
    const account = store.config.accounts[agent.account];
    if (account.provider !== 'openai')
      throw new Error('Codex transport requires an OpenAI provider account');
    if (!apiKey.trim()) throw new Error('OpenAI API key is required');
    const state = identityStore.providerState(id);
    if (!state?.remote_id || state.type !== 'gpt-api')
      throw new Error('Codex agent session is not initialized');
    this.sessionId = state.remote_id;
    this.client =
      options.client ?? createOpenAIClient(account, apiKey, options);
  }

  private check(agentId: string, batch: Batch): void {
    if (
      agentId !== this.store.config.agents[this.id].agent.id ||
      batch.bridge_id !== this.id
    )
      throw new PermanentFailure('agent identity does not match the exchange');
  }

  async send(agentId: string, batch: Batch): Promise<AgentReply> {
    this.check(agentId, batch);
    const signal = openAIRequestSignal(this.options);
    try {
      const result = await this.client.beta.agents.sessions
        .stream(
          this.sessionId,
          { input: batch.payload, idempotencyKey: batch.id },
          { signal },
        )
        .finalResult();
      if (!result.output_text.trim())
        throw new Error('Codex returned no final text');
      return { text: result.output_text, nativeId: result.turn_id };
    } catch {
      // Closing the observer does not cancel a managed turn. Never resend blindly.
      throw new Error('Codex turn interrupted; outcome unknown');
    }
  }

  async reconcile(
    agentId: string,
    batch: Batch,
  ): Promise<Reconciliation<AgentReply>> {
    this.check(agentId, batch);
    // Durable turn/event reconciliation belongs to the later asynchronous-run pass.
    return { status: 'unknown' };
  }
}
