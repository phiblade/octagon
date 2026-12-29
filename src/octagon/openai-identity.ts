import { OctagonConfig } from './config';
import { externalFailure } from './diagnostics';
import {
  createOpenAIClient,
  OpenAIClientOptions,
  openAIRequestSignal,
} from './openai-client';
import { ConversationStore } from './store';

export interface OpenAIIdentityOptions extends OpenAIClientOptions {
  /** Already-resolved values; never persist or log this object. */
  secretValues?: Record<string, Record<string, string>>;
}

/** Audit configured IDs first, then provision only genuinely new OpenAI agents. */
export async function initializeOpenAIIdentities(
  config: OctagonConfig,
  apiKeys: Record<string, string>,
  store: ConversationStore,
  options: OpenAIIdentityOptions = {},
): Promise<void> {
  store.syncRoles(config);
  const audited: {
    id: string;
  }[] = [];
  for (const [id, agent] of Object.entries(config.agents)) {
    if (
      agent.agent.type === 'kindroid' ||
      agent.agent.type === 'gpt-plan-local' ||
      agent.agent.type === 'gpt-plan-cloud'
    )
      continue;
    const configuredId =
      agent.agent.type === 'gpt'
        ? agent.agent.conversation_id
        : agent.agent.session_id;
    store.auditProviderState(
      id,
      agent.agent.type,
      agent.agent.id,
      configuredId,
    );
    if (agent.agent.type === 'gpt-api')
      store.auditProviderSecrets(
        id,
        Object.fromEntries(
          agent.secrets.map((alias) => [
            alias,
            {
              expose_as: config.secrets[alias].expose_as,
              allowed_hosts: config.secrets[alias].allowed_hosts,
            },
          ]),
        ),
      );
    audited.push({ id });
  }

  for (const { id } of audited) {
    const agent = config.agents[id];
    let state = store.providerState(id)!;
    const existingId = state.remote_id;
    const configuredSecrets = agent.secrets;
    const sessionConfiguration =
      agent.agent.type === 'gpt-api'
        ? JSON.stringify({
            instructions: null,
            effort: agent.agent.effort ?? null,
          })
        : undefined;
    const allowedDomains = [
      ...new Set(
        configuredSecrets.flatMap(
          (alias) => config.secrets[alias].allowed_hosts,
        ),
      ),
    ];
    if (
      agent.agent.type === 'gpt-api' &&
      !configuredSecrets.length &&
      state.vault?.attached === true
    )
      throw new Error(
        `Cannot detach hosted environment credentials from agent ${id} as a reversible configuration change; create a new gpt-api session or explicitly migrate its durable provider state`,
      );
    // Responses API conversations need no startup mutation. Hosted session
    // instructions are immutable; never claim to update them in place.
    if (existingId !== null) {
      if (agent.agent.type !== 'gpt-api') {
        if (state.target !== agent.agent.id)
          store.saveProviderTarget(id, agent.agent.id);
        continue;
      }
      if (state.configuration) {
        const previous = JSON.parse(state.configuration) as {
          instructions?: string | null;
        };
        if (previous.instructions)
          throw new Error(
            `Agent ${id} has a hosted session with old custom instructions; create a new session and database to clear them`,
          );
      }
      if (
        !configuredSecrets.length &&
        state.configuration === sessionConfiguration &&
        state.target === agent.agent.id
      )
        continue;
    }
    const account = config.accounts[agent.account];
    const apiKey = apiKeys[id];
    if (!apiKey) throw new Error('Missing OpenAI API key for agent');
    const client = createOpenAIClient(account, apiKey, options);
    const signal = openAIRequestSignal(options);
    let remoteId = existingId;
    let vaultId: string | undefined;
    let existingSession;
    if (
      agent.agent.type === 'gpt-api' &&
      remoteId !== null &&
      (!state.configuration || configuredSecrets.length)
    ) {
      try {
        existingSession = await client.beta.agents.sessions.retrieve(remoteId, {
          signal,
        });
      } catch (error) {
        throw externalFailure(
          `Cannot inspect Codex session for agent ${id}`,
          error,
        );
      }
      if (existingSession.agent?.instructions)
        throw new Error(
          `Agent ${id} has a hosted session with old custom instructions; create a new session and database to clear them`,
        );
    }

    if (agent.agent.type === 'gpt-api' && configuredSecrets.length) {
      if (remoteId !== null) {
        const environment = existingSession!.environment;
        const missingDomains =
          environment.type === 'openai_hosted'
            ? allowedDomains.filter(
                (domain) =>
                  !environment.network.allowed_domains.includes(domain),
              )
            : allowedDomains;
        if (
          environment.type !== 'openai_hosted' ||
          environment.network.access !== 'restricted' ||
          missingDomains.length
        )
          throw new Error(
            `Codex session for agent ${id} cannot use configured secrets; its environment must use restricted networking for ${allowedDomains.join(', ')}. Create a new session by removing session_id and resetting or explicitly migrating its durable provider state`,
          );
        if (
          state.vault?.attached !== true ||
          !state.vault.id ||
          !existingSession!.vault_ids.includes(state.vault.id)
        )
          throw new Error(
            `Codex session for agent ${id} cannot add hosted environment-variable credentials after creation; create a new session by removing session_id and resetting or explicitly migrating its durable provider state`,
          );
      }
      if (!state.vault)
        throw new Error(`Provider vault state is missing for agent ${id}`);
      if (state.vault.id === null) {
        try {
          const vault = await client.beta.agents.vaults.create(
            {
              name: `Octagon: ${id}`,
              metadata: { octagon_agent: id },
            },
            {
              signal,
              idempotencyKey: `octagon:vault:${state.vault.creation_key}`,
            },
          );
          state = store.saveProviderVault(id, vault.id);
        } catch (error) {
          throw externalFailure(
            `Cannot create credential vault for agent ${id}`,
            error,
          );
        }
      }
      const persistedVault = state.vault;
      if (!persistedVault?.id)
        throw new Error(`Provider vault state is missing for agent ${id}`);
      vaultId = persistedVault.id;
      for (const alias of configuredSecrets) {
        const definition = config.secrets[alias];
        const value = options.secretValues?.[id]?.[alias];
        if (!value)
          throw new Error(`Missing resolved secret ${alias} for agent ${id}`);
        const credential = store.providerState(id)!.vault!.credentials[alias];
        try {
          if (credential.id === null) {
            const created = await client.beta.agents.vaults.credentials.create(
              vaultId,
              {
                name: `${id}: ${alias}`,
                metadata: { octagon_agent: id, octagon_secret: alias },
                auth: {
                  type: 'environment_variable',
                  secret_name: definition.expose_as,
                  secret_value: value,
                  networking: {
                    type: 'limited',
                    allowed_hosts: definition.allowed_hosts,
                  },
                },
              },
              {
                signal,
                idempotencyKey: `octagon:credential:${credential.creation_key}`,
              },
            );
            state = store.saveProviderCredential(id, alias, created.id);
          } else {
            await client.beta.agents.vaults.credentials.update(
              credential.id,
              {
                vault_id: vaultId,
                auth: {
                  type: 'environment_variable',
                  secret_value: value,
                },
              },
              { signal },
            );
          }
        } catch (error) {
          throw externalFailure(
            `Cannot configure secret ${alias} for agent ${id}`,
            error,
          );
        }
      }
    }

    const action =
      remoteId !== null
        ? `Cannot configure Codex session for agent ${id}`
        : agent.agent.type === 'gpt'
          ? `Cannot create GPT conversation for agent ${id}`
          : `Cannot create Codex session for agent ${id}`;
    try {
      if (remoteId !== null) {
        const update: NonNullable<
          Parameters<typeof client.beta.agents.sessions.update>[1]
        > & { vault_ids?: string[] } = {
          ...(agent.agent.type === 'gpt-api'
            ? {
                agent: {
                  ...(state.target !== agent.agent.id
                    ? { model: agent.agent.id }
                    : {}),
                  ...(agent.agent.effort
                    ? { reasoning: { effort: agent.agent.effort } }
                    : {}),
                },
              }
            : {}),
          ...(vaultId !== undefined ? { vault_ids: [vaultId] } : {}),
        };
        await client.beta.agents.sessions.update(remoteId, update, { signal });
      } else if (agent.agent.type === 'gpt') {
        const conversation = await client.conversations.create(
          { metadata: { octagon_agent: id } },
          {
            signal,
            idempotencyKey: `octagon:${state.creation_key}`,
          },
        );
        remoteId = conversation.id;
      } else {
        const session = await client.beta.agents.sessions.create(
          {
            agent: {
              model: agent.agent.id,
              ...(agent.agent.effort
                ? { reasoning: { effort: agent.agent.effort } }
                : {}),
            },
            environment: {
              type: 'openai_hosted',
              network: configuredSecrets.length
                ? {
                    access: 'restricted',
                    allowed_domains: allowedDomains,
                  }
                : { access: 'enabled' },
            },
            metadata: { octagon_agent: id },
            ...(vaultId ? { vault_ids: [vaultId] } : {}),
          },
          {
            signal,
            idempotencyKey: `octagon:${state.creation_key}`,
          },
        );
        remoteId = session.id;
      }
    } catch (error) {
      throw externalFailure(action, error);
    }
    if (existingId === null) store.saveProviderState(id, remoteId);
    if (state.target !== agent.agent.id)
      store.saveProviderTarget(id, agent.agent.id);
    if (sessionConfiguration !== undefined)
      store.saveProviderConfiguration(id, sessionConfiguration);
    if (state.vault && vaultId !== undefined)
      store.saveProviderVaultAttachment(id, true);
  }
}
