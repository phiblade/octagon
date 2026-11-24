import { Document, Scalar, isScalar, parseDocument, visit } from 'yaml';
import { BatchMember, StoredMessage } from '../native/types';

export type DMResponse =
  | { action: 'reply'; text: string }
  | { action: 'note'; text: string }
  | { action: 'ignore' };

interface DMMessage {
  id?: string;
  at: string;
  from: string;
  edited_at?: string;
  fragment?: { offset: number; more: boolean };
  text: string;
}

interface DMEnvelope {
  batch: string;
  source: { type: 'dm'; id: string; name: string };
  messages_remaining?: number;
  messages: DMMessage[];
}

export const dmResponseInstructions = `For direct messages, respond with exactly one YAML mapping and no Markdown fence. Use action: reply with a nonempty text field to send text to the originating conversation, action: note with a nonempty text field to save a private note without publishing, or action: ignore with no text field to publish nothing.`;

function singleLine(value: string): string {
  return value.replace(/[\r\n\u2028\u2029]+/g, ' ');
}

/** Do not cut between the two UTF-16 units of a non-BMP character. */
function safeEnd(text: string, end: number): number {
  if (
    end > 0 &&
    end < text.length &&
    text[end - 1] === '\r' &&
    text[end] === '\n'
  )
    return end - 1;
  if (
    end > 0 &&
    end < text.length &&
    /[\uD800-\uDBFF]/.test(text[end - 1]) &&
    /[\uDC00-\uDFFF]/.test(text[end])
  )
    return end - 1;
  return end;
}

function timestamp(value: number): string {
  return new Date(value)
    .toISOString()
    .replace('T', ' ')
    .replace(/:\d{2}\.\d{3}Z$/, 'Z');
}

/** Format source ranges without changing the durable source text or offsets. */
function compactBody(content: string, start: number, end: number): string {
  return content.slice(start, end).replace(/\r\n?/g, '\n');
}

function stringifyEnvelope(value: DMEnvelope): string {
  const doc = new Document(value);
  visit(doc, {
    Pair(_key, pair) {
      if (
        isScalar(pair.key) &&
        pair.key.value === 'text' &&
        isScalar(pair.value)
      )
        pair.value.type = Scalar.BLOCK_LITERAL;
    },
  });
  return doc.toString({ lineWidth: 0 });
}

function message(
  source: StoredMessage,
  start: number,
  end: number,
  includeId: boolean,
): DMMessage {
  return {
    ...(includeId ? { id: source.id } : {}),
    at: timestamp(source.timestamp),
    from: singleLine(source.speaker),
    ...(source.version ? { edited_at: timestamp(source.version) } : {}),
    ...(start || end < source.content.length
      ? {
          fragment: {
            offset: start,
            more: end < source.content.length,
          },
        }
      : {}),
    text: compactBody(source.content, start, end),
  };
}

function envelope(
  id: string,
  channel: string,
  name: string,
  messages: DMMessage[],
  remaining: number,
): string {
  return stringifyEnvelope({
    batch: id,
    source: { type: 'dm', id: channel, name: singleLine(name) },
    ...(remaining ? { messages_remaining: remaining } : {}),
    messages,
  });
}

/** Assemble the compact, self-describing YAML envelope used only for DMs. */
export function assembleDMBatch(
  id: string,
  channel: string,
  name: string,
  pending: StoredMessage[],
  maxChars: number,
  includeMessageIds = false,
): { payload: string; members: BatchMember[] } {
  const messages: DMMessage[] = [];
  const members: BatchMember[] = [];
  let completed = 0;
  for (const source of pending) {
    const render = (end: number) => {
      const complete = end === source.content.length;
      const remaining = pending.length - completed - (complete ? 1 : 0);
      return envelope(
        id,
        channel,
        name,
        [...messages, message(source, source.offset, end, includeMessageIds)],
        remaining,
      );
    };
    let end = source.content.length;
    if (render(end).length > maxChars) {
      if (members.length) break;
      let low = source.offset;
      let high = source.content.length;
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if (render(middle).length <= maxChars) low = middle;
        else high = middle - 1;
      }
      end = safeEnd(source.content, low);
      if (end <= source.offset)
        throw new Error(
          'Batch budget cannot fit DM envelope, message metadata and one character',
        );
    }
    messages.push(message(source, source.offset, end, includeMessageIds));
    members.push({
      messageId: source.id,
      version: source.version,
      start: source.offset,
      end,
    });
    if (end === source.content.length) completed++;
    else break;
  }
  if (!members.length) throw new Error('Cannot assemble an empty DM batch');
  const payload = envelope(
    id,
    channel,
    name,
    messages,
    pending.length - completed,
  );
  if (payload.length > maxChars)
    throw new Error('DM batch exceeded configured budget');
  return { payload, members };
}

function mapping(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('DM response must be a YAML mapping');
  return value as Record<string, unknown>;
}

/** Parse the complete DM response document; extra fields fail closed. */
export function parseDMResponse(source: string): DMResponse {
  const doc = parseDocument(source, { uniqueKeys: true });
  if (doc.errors.length || doc.warnings.length)
    throw new Error('Invalid DM response YAML');
  let value: unknown;
  try {
    value = doc.toJS({ maxAliasCount: 0 });
  } catch {
    throw new Error('DM response YAML aliases are not supported');
  }
  const row = mapping(value);
  if (Object.keys(row).some((key) => !['action', 'text'].includes(key)))
    throw new Error('DM response contains an unknown field');
  if (row.action === 'ignore') {
    if ('text' in row) throw new Error('An ignored DM response has no text');
    return { action: 'ignore' };
  }
  if (row.action !== 'reply' && row.action !== 'note')
    throw new Error('Unknown DM response action');
  if (typeof row.text !== 'string' || !row.text.trim())
    throw new Error('DM response text must be nonempty');
  return { action: row.action, text: row.text };
}
