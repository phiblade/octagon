import OpenAI from 'openai';
import { ProviderAccountConfig } from './config';

export interface OpenAIClientOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export function createOpenAIClient(
  account: ProviderAccountConfig,
  apiKey: string,
  options: OpenAIClientOptions = {},
): OpenAI {
  return new OpenAI({
    apiKey,
    baseURL: account.base_url ?? 'https://api.openai.com/v1',
    fetch: options.fetch,
    maxRetries: 0,
    timeout: options.timeoutMs ?? 180000,
  });
}

export function openAIRequestSignal(options: OpenAIClientOptions): AbortSignal {
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 180000);
  return options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
}
