import { createPrivateKey, randomUUID, sign } from 'node:crypto';
import type { AgentRuntime, RuntimeConfig } from './types';

type KindroidConfig = Extract<RuntimeConfig, { type: 'kindroid' }>;

function webhookSettings(runtime: KindroidConfig, env: NodeJS.ProcessEnv) {
  let url: URL;
  try {
    url = new URL(env[runtime.webhook_url_env] ?? '');
  } catch {
    throw new Error(
      'Kindroid webhook URL must be a Kindroid webhook HTTPS address',
    );
  }
  if (
    url.origin !== 'https://in.kinusercontent.com' ||
    url.pathname === '/' ||
    url.username ||
    url.password ||
    url.hash
  ) {
    throw new Error(
      'Kindroid webhook URL must be a Kindroid webhook HTTPS address',
    );
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(runtime.kin_id)) {
    throw new Error('Invalid Kindroid Kin ID');
  }
  let key;
  try {
    key = createPrivateKey(
      (env[runtime.webhook_secret_env] ?? '').replace(/\\n/g, '\n'),
    );
  } catch {
    throw new Error(
      'Kindroid webhook signing key must be an Ed25519 PKCS#8 PEM',
    );
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error(
      'Kindroid webhook signing key must be an Ed25519 PKCS#8 PEM',
    );
  }
  return { url, key, kin: runtime.kin_id };
}

export function validateKindroidRuntime(
  runtime: KindroidConfig,
  env: NodeJS.ProcessEnv,
): void {
  webhookSettings(runtime, env);
}

export function createKindroidRuntime(
  runtime: KindroidConfig,
  env: NodeJS.ProcessEnv,
  fetcher: typeof fetch = fetch,
): AgentRuntime {
  const { url, key, kin } = webhookSettings(runtime, env);
  return {
    queued: true,
    async start(_prompt, signal) {
      signal.throwIfAborted();
      const event = 'octagon.inbox.v1';
      const issued_at = Date.now();
      const nonce = randomUUID();
      const signature = sign(
        null,
        Buffer.from(JSON.stringify([event, kin, issued_at, nonce])),
        key,
      );
      let response: Response;
      try {
        response = await fetcher(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Octagon-Signature': signature.toString('base64url'),
          },
          body: JSON.stringify({ event, kin, issued_at, nonce }),
          redirect: 'error',
          signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
        });
      } catch {
        throw new Error('Kindroid webhook request failed');
      }
      await response.body?.cancel().catch(() => undefined);
      if (!response.ok)
        throw new Error(`Kindroid webhook returned HTTP ${response.status}`);
    },
  };
}
