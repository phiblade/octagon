import {
  AgentReply,
  AgentTransport,
  Batch,
  PermanentFailure,
  Reconciliation,
  RejectedRequest,
} from '../native/types';
import { dmResponseInstructionsFor } from './dm-protocol';
import { OpenAIClientOptions } from './openai-client';
import { ConversationStore } from './store';

export interface OpenAIOptions extends OpenAIClientOptions {
  now?: () => number;
}

function retryAfter(value: string | null, now: number): number {
  if (value === null) return 30000;
  const seconds = Number(value);
  const delay = Number.isFinite(seconds)
    ? seconds * 1000
    : Date.parse(value) - now;
  return Number.isFinite(delay) && delay >= 0 ? Math.max(1000, delay) : 30000;
}

export function parseOpenAIResponse(value: unknown): AgentReply {
  const response = value as {
    id?: unknown;
    output_text?: unknown;
    output?: {
      content?: { type?: unknown; text?: unknown; refusal?: unknown }[];
    }[];
  };
  if (!response || typeof response.id !== 'string' || !response.id)
    throw new Error('Invalid OpenAI response identity');
  const pieces: string[] = [];
  if (typeof response.output_text === 'string')
    pieces.push(response.output_text);
  if (!pieces.length && Array.isArray(response.output))
    for (const item of response.output)
      if (Array.isArray(item?.content))
        for (const part of item.content) {
          if (part?.type === 'output_text' && typeof part.text === 'string')
            pieces.push(part.text);
          else if (part?.type === 'refusal' && typeof part.refusal === 'string')
            pieces.push(part.refusal);
        }
  const text = pieces.join('');
  if (!text.trim()) throw new Error('OpenAI returned no text; outcome unknown');
  return { text, nativeId: response.id };
}

/** OpenAI Responses API provider. Unknown POST outcomes remain blocked for safe review. */
export class OctagonOpenAI implements AgentTransport {
  private readonly baseUrl: string;
  private readonly conversationId: string;

  constructor(
    private readonly store: ConversationStore,
    private readonly id: string,
    private readonly apiKey: string,
    private readonly options: OpenAIOptions = {},
    identityStore: ConversationStore = store,
  ) {
    const agent = store.config.agents[id];
    if (!agent || agent.agent.type !== 'gpt')
      throw new Error('OpenAI transport requires a GPT agent');
    const account = store.config.accounts[agent.account];
    if (account.provider !== 'openai')
      throw new Error('OpenAI transport requires an OpenAI provider account');
    if (!apiKey.trim()) throw new Error('OpenAI API key is required');
    const state = identityStore.providerState(id);
    if (!state?.remote_id || state.type !== 'gpt')
      throw new Error('OpenAI conversation is not initialized');
    this.conversationId = state.remote_id;
    this.baseUrl = account.base_url ?? 'https://api.openai.com/v1';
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
    const now = this.options.now?.() ?? Date.now();
    const timeout = AbortSignal.timeout(this.options.timeoutMs ?? 180000);
    const signal = this.options.signal
      ? AbortSignal.any([timeout, this.options.signal])
      : timeout;
    const target = this.store.config.agents[this.id].agent;
    const instructions = [
      this.store.roleInstructions(this.id),
      this.store.conversation
        ? dmResponseInstructionsFor(this.store.agentMessageTargets(this.id))
        : undefined,
    ]
      .filter((value): value is string => value !== undefined)
      .join('\n\n');
    let response: Response;
    try {
      response = await (this.options.fetch ?? fetch)(
        `${this.baseUrl}/responses`,
        {
          method: 'POST',
          redirect: 'error',
          signal,
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: agentId,
            input: batch.payload,
            store: true,
            ...(instructions ? { instructions } : {}),
            ...(target.effort ? { reasoning: { effort: target.effort } } : {}),
            conversation: this.conversationId,
          }),
        },
      );
    } catch {
      throw new Error('OpenAI request interrupted; outcome unknown');
    }
    if (response.status === 429) {
      const delay = retryAfter(response.headers.get('retry-after'), now);
      await response.body?.cancel();
      throw new RejectedRequest('OpenAI HTTP 429', delay);
    }
    if ([408, 409].includes(response.status)) {
      await response.body?.cancel();
      throw new RejectedRequest(`OpenAI HTTP ${response.status}`);
    }
    if (!response.ok) {
      await response.body?.cancel();
      if ([400, 401, 403, 404, 413, 422].includes(response.status))
        throw new PermanentFailure(
          `OpenAI HTTP ${response.status}; check provider configuration`,
        );
      throw new Error(`OpenAI HTTP ${response.status}; outcome unknown`);
    }
    let data: unknown;
    try {
      data = await response.json();
    } catch {
      throw new Error('Invalid OpenAI response JSON; outcome unknown');
    }
    return parseOpenAIResponse(data);
  }

  async reconcile(
    agentId: string,
    batch: Batch,
  ): Promise<Reconciliation<AgentReply>> {
    this.check(agentId, batch);
    // The Responses API cannot discover a response when a POST acknowledgement
    // was lost before its response ID arrived. Never resend an uncertain turn.
    return { status: 'unknown' };
  }
}
