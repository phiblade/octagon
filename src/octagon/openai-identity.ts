import { dmResponseInstructions } from './dm-protocol';
import { OctagonConfig } from './config';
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
  const missing: { id: string; creationKey: string }[] = [];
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
    if (state.remote_id === null)
      missing.push({ id, creationKey: state.creation_key });
  }

  for (const { id, creationKey } of missing) {
    const agent = config.agents[id];
    const account = config.accounts[agent.account];
    const apiKey = apiKeys[id];
    if (!apiKey) throw new Error('Missing OpenAI API key for agent');
    const client = createOpenAIClient(account, apiKey, options);
    const signal = openAIRequestSignal(options);
    let remoteId: string;
    try {
      if (agent.agent.type === 'gpt') {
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
    } catch {
      throw new Error('Cannot initialize OpenAI agent identity');
    }
    store.saveProviderState(id, remoteId);
  }
}
