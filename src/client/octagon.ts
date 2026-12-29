import type { ChatMessage, ChatSnapshot } from '../chat-types.js';

export interface Page {
  messages: ChatMessage[];
  next_before?: number;
}

export interface Post {
  to: string;
  text: string;
  mentions: string[];
  wake: boolean;
  key: string;
}

export class ConnectionError extends Error {
  constructor(
    message: string,
    readonly fatal = false,
  ) {
    super(message);
  }
}

export function endpoint(input = 'http://127.0.0.1:4318') {
  const url = new URL(input);
  const local = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/' ||
    (url.protocol !== 'https:' && !(local && url.protocol === 'http:'))
  )
    throw new Error('Use an HTTPS server origin or a local Octagon address.');
  return { origin: url.origin, local };
}

/** Private participant API. No database, provider or relay credentials required. */
export class OctagonClient {
  private readonly origin: string;
  private readonly closed = new AbortController();

  constructor(
    url: string,
    private readonly token: string,
  ) {
    this.origin = endpoint(url).origin;
  }

  close() {
    this.closed.abort();
  }

  private async request(path: string, signal: AbortSignal, args?: object) {
    const response = await fetch(this.origin + path, {
      method: args ? 'POST' : 'GET',
      headers: {
        authorization: 'Bearer ' + this.token,
        ...(args
          ? { 'content-type': 'application/json' }
          : { accept: 'text/event-stream' }),
      },
      body: args ? JSON.stringify(args) : undefined,
      signal: AbortSignal.any([signal, this.closed.signal]),
      redirect: 'error',
    });
    if (!response.ok) {
      const result = (await response.json().catch(() => null)) as {
        error?: string;
      } | null;
      throw new ConnectionError(
        response.status === 404
          ? 'Chat API unavailable. Update and restart Octagon.'
          : (result?.error ?? 'Server returned HTTP ' + response.status),
        [401, 403, 404].includes(response.status),
      );
    }
    return response;
  }

  private async post<T>(path: string, args: object): Promise<T> {
    const response = await this.request(
      '/api/' + path,
      AbortSignal.timeout(15000),
      args,
    );
    return (await response.json()) as T;
  }

  history(address: string, before?: number) {
    return this.post<Page>('tools/get_history', {
      with: address,
      before,
      limit: 50,
    });
  }

  acknowledge(ids: number[]) {
    return this.post<{ acknowledged: number }>('tools/acknowledge_messages', {
      ids,
    });
  }

  send(input: Post) {
    return this.post<{ id: number }>('tools/send_message', input);
  }

  command(channel: string, text: string) {
    return this.post<{ reply: string }>('command', { channel, text });
  }

  /** Octagon sends one JSON data line per event and periodic comment heartbeats. */
  async *events(): AsyncGenerator<ChatSnapshot> {
    const timeout = new AbortController();
    const deadline = () => setTimeout(() => timeout.abort(), 35000).unref();
    let timer = deadline();
    try {
      const response = await this.request('/api/chat/events', timeout.signal);
      if (
        !response.body ||
        !response.headers.get('content-type')?.startsWith('text/event-stream')
      )
        throw new ConnectionError('Expected an Octagon chat stream.', true);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) return;
        clearTimeout(timer);
        timer = deadline();
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop()!;
        for (const line of lines) {
          if (line.startsWith('data:'))
            yield JSON.parse(line.slice(5)) as ChatSnapshot;
        }
      }
    } finally {
      clearTimeout(timer);
      timeout.abort();
    }
  }
}
