import { dmResponseInstructions } from './dm-protocol';
import { OctagonConfig } from './config';
import { externalFailure } from './diagnostics';
import {
  createOpenAIClient,
  OpenAIClientOptions,
  openAIRequestSignal,
} from './openai-client';
import { ConversationStore } from './store';

/** Audit configured IDs first, then provision only genuinely new OpenAI agents. */
export async function initializeOpenAIIdentities(
  config: OctagonConfig,
  apiKeys: Record<string, string>,
  store: ConversationStore,
  options: OpenAIClientOptions = {},
): Promise<void> {
  const audited: {
    id: string;
    creationKey: string;
    remoteId: string | null;
  }[] = [];
  for (const [id, agent] of Object.entries(config.agents)) {
    if (agent.agent.type === 'kindroid') continue;
    const configuredId =
      agent.agent.type === 'gpt'
        ? agent.agent.conversation_id
        : agent.agent.session_id;
    const state = store.auditProviderState(
      id,
      agent.agent.type,
      agent.agent.id,
      configuredId,
    );
    audited.push({
      id,
      creationKey: state.creation_key,
      remoteId: state.remote_id,
    });
  }

  for (const { id, creationKey, remoteId: existingId } of audited) {
    const agent = config.agents[id];
    if (
      existingId !== null &&
      (agent.agent.type !== 'codex' || agent.agent.effort === undefined)
    )
      continue;
    const account = config.accounts[agent.account];
    const apiKey = apiKeys[id];
    if (!apiKey) throw new Error('Missing OpenAI API key for agent');
    const client = createOpenAIClient(account, apiKey, options);
    const signal = openAIRequestSignal(options);
    let remoteId = existingId;
    const action =
      remoteId !== null
        ? `Cannot configure Codex session for agent ${id}`
        : agent.agent.type === 'gpt'
          ? `Cannot create GPT conversation for agent ${id}`
          : `Cannot create Codex session for agent ${id}`;
    try {
      if (remoteId !== null) {
        await client.beta.agents.sessions.update(
          remoteId,
          { agent: { reasoning: { effort: agent.agent.effort } } },
          { signal },
        );
      } else if (agent.agent.type === 'gpt') {
        const conversation = await client.conversations.create(
          { metadata: { octagon_agent: id } },
          {
            signal,
            idempotencyKey: `octagon:${creationKey}`,
          },
        );
        remoteId = conversation.id;
      } else {
        const instructions = [agent.agent.instructions, dmResponseInstructions]
          .filter((value): value is string => value !== undefined)
          .join('\n\n');
        const session = await client.beta.agents.sessions.create(
          {
            agent: {
              model: agent.agent.id,
              ...(instructions ? { instructions } : {}),
              ...(agent.agent.effort
                ? { reasoning: { effort: agent.agent.effort } }
                : {}),
            },
            environment: {
              type: 'openai_hosted',
              network: { access: 'enabled' },
            },
            metadata: { octagon_agent: id },
          },
          {
            signal,
            idempotencyKey: `octagon:${creationKey}`,
          },
        );
        remoteId = session.id;
      }
    } catch (error) {
      throw externalFailure(action, error);
    }
    if (existingId === null) store.saveProviderState(id, remoteId);
  }
}
