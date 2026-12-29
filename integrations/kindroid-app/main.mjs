import { spawnSync } from 'node:child_process';
import { createPublicKey, verify } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const manifest = JSON.parse(
  readFileSync(new URL('./kin.json', import.meta.url), 'utf8'),
);
const specs = new Map(manifest.actions.map(({ name, input }) => [name, input]));
const noticeEvent = 'octagon.inbox.v1';
const replayFile = 'octagon-notices.json';
const deliveryWindow = 7 * 24 * 60 * 60_000;
const maxFuture = 60_000;
// Keep every claimed nonce for at least as long as its signature is accepted.
const replayRetention = deliveryWindow + maxFuture;
const maxSummary = 3800; // Kindroid's limit is 4,000 characters.
const kinId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const noncePattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const inboxFile = /^inbox\/[A-Za-z0-9_.-]+\.json$/;
const note =
  'Octagon has an inbox update. Use Octagon check_messages when appropriate.';

class AppError extends Error {}

function object(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validInteger(value, min, max = Number.MAX_SAFE_INTEGER) {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

export function checkSettings(config) {
  if (
    !object(config) ||
    typeof config.kin !== 'string' ||
    !kinId.test(config.kin) ||
    typeof config.host !== 'string' ||
    config.host.length > 253 ||
    !config.host.includes('.') ||
    !config.host
      .split('.')
      .every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part)) ||
    typeof config.reachOut !== 'boolean'
  )
    throw new AppError('Configure an Octagon HTTPS hostname and one Kin ID.');
  try {
    if (
      typeof config.noticePublicKey !== 'string' ||
      !/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----$/.test(
        config.noticePublicKey.trim(),
      )
    ) {
      throw new Error();
    }
    const key = createPublicKey(config.noticePublicKey);
    if (key.asymmetricKeyType !== 'ed25519') throw new Error();
    return key;
  } catch {
    throw new AppError('Configure an Ed25519 public key for Octagon notices.');
  }
}

function callKin(args, input) {
  const result = spawnSync('kin', args, {
    encoding: 'utf8',
    input,
    timeout: 8000,
    maxBuffer: 2 * 1024 * 1024,
  });
  if (result.status === 0) return result.stdout;
  if (
    args[0] === 'files' &&
    args[1] === 'get' &&
    result.status === 1 &&
    result.stderr.startsWith('kin: 404 ')
  ) {
    return undefined;
  }
  throw new AppError('Kindroid could not complete the Octagon action.');
}

function actionInput(spec, input) {
  if (
    !object(input) ||
    Object.keys(input).some((name) => !Object.hasOwn(spec.properties, name)) ||
    spec.required?.some((name) => !Object.hasOwn(input, name))
  ) {
    throw new AppError('Invalid Octagon action arguments.');
  }
  const {
    offset,
    member_offset: memberOffset,
    message_id: messageId,
    ...toolInput
  } = input;
  if (
    (offset !== undefined && !validInteger(offset, 0)) ||
    (memberOffset !== undefined && !validInteger(memberOffset, 0)) ||
    (messageId !== undefined &&
      !validInteger(messageId, 1, Number.MAX_SAFE_INTEGER - 1)) ||
    (input.limit !== undefined && !validInteger(input.limit, 1, 10))
  ) {
    throw new AppError('Invalid Octagon page arguments.');
  }
  return {
    offset: offset ?? 0,
    memberOffset: memberOffset ?? 0,
    messageId,
    toolInput,
  };
}

async function octagonTool(host, name, input, fetcher) {
  let response;
  try {
    response = await fetcher(`https://${host}/api/tools/${name}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer {{secret:octagon}}',
      },
      body: JSON.stringify(input),
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new AppError(
      'Could not reach Octagon. Retry a send only with the same key and arguments.',
    );
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new AppError(
      `Octagon rejected the request (HTTP ${response.status}).`,
    );
  }
  const data = await response.json().catch(() => undefined);
  if (!object(data) || Object.hasOwn(data, 'error')) {
    throw new AppError('Octagon did not complete the request.');
  }
  return data;
}

function project(row, keys) {
  if (!object(row)) throw new AppError('Octagon returned an invalid result.');
  return Object.fromEntries(
    keys.filter((key) => Object.hasOwn(row, key)).map((key) => [key, row[key]]),
  );
}

function fits(data) {
  return JSON.stringify(data).length <= maxSummary;
}

function largestFragment(fragment, start, length) {
  let low = start + 1;
  let high = Math.min(length, start + maxSummary);
  while (low < high) {
    const end = Math.ceil((low + high) / 2);
    if (fits(fragment(end))) low = end;
    else high = end - 1;
  }
  return fragment(low);
}

function listPage(action, data, { offset, memberOffset }) {
  const contacts = action === 'list_contacts';
  const field = contacts ? 'contacts' : 'channels';
  const keys = contacts
    ? ['id', 'name', 'role', 'kind']
    : ['id', 'name', 'visibility', 'mentions', 'members'];
  if (!Array.isArray(data[field]))
    throw new AppError('Octagon returned an invalid list.');
  const page = [];
  for (let index = offset; index < data[field].length; index++) {
    const row = project(data[field][index], keys);
    if (
      !memberOffset &&
      fits({ [field]: [...page, row], next: { offset: index + 1 } })
    ) {
      page.push(row);
      continue;
    }
    if (page.length) return { [field]: page, next: { offset: index } };
    if (!Array.isArray(row.members) || memberOffset >= row.members.length) {
      throw new AppError('That Octagon channel member page is unavailable.');
    }
    const fragment = (end) => ({
      channels: [
        {
          ...row,
          members: row.members.slice(memberOffset, end),
          member_offset: memberOffset,
        },
      ],
      ...(end < row.members.length
        ? { next: { offset: index, member_offset: end } }
        : index + 1 < data.channels.length
          ? { next: { offset: index + 1 } }
          : {}),
    });
    return largestFragment(fragment, memberOffset, row.members.length);
  }
  return { [field]: page };
}

function messagePage(action, data, { offset, messageId, toolInput }) {
  const history = action === 'get_history';
  const cursor = (id) =>
    history ? { with: toolInput.with, before: id } : { after: id };
  const nextId = history ? data.next_before : data.next_after;
  if (!Array.isArray(data.messages))
    throw new AppError('Octagon returned an invalid message list.');
  if (messageId !== undefined && data.messages[0]?.id !== messageId) {
    throw new AppError('That message is no longer available on this page.');
  }
  const messages = [];
  for (const row of data.messages) {
    const message = project(row, [
      'id',
      'from',
      'to',
      'text',
      'at',
      'mentions',
      'visibility',
      'retry_required',
      'can_command',
    ]);
    if (
      !validInteger(message.id, 1, Number.MAX_SAFE_INTEGER - 1) ||
      typeof message.text !== 'string'
    ) {
      throw new AppError('Octagon returned an invalid message.');
    }
    const next = cursor(message.id);
    if (!offset && fits({ messages: [...messages, message], next })) {
      messages.push(message);
      continue;
    }
    if (messages.length) return { messages, next: cursor(messages.at(-1).id) };

    // Return a complete JSON result even for an individual message longer than Kindroid can show.
    const mentions = message.mentions ?? [];
    const characters = Array.from(message.text);
    const length = mentions.length + characters.length;
    if (offset >= length)
      throw new AppError('That message fragment is unavailable.');
    const fragment = (end) => ({
      messages: [
        {
          ...message,
          text: characters
            .slice(
              Math.max(0, offset - mentions.length),
              Math.max(0, end - mentions.length),
            )
            .join(''),
          ...(mentions.length ? { mentions: mentions.slice(offset, end) } : {}),
          offset,
          complete: end === length,
        },
      ],
      ...(end === length
        ? data.messages.length > 1 || nextId
          ? { next }
          : {}
        : {
            next: {
              ...cursor(history ? message.id + 1 : message.id - 1),
              message_id: message.id,
              offset: end,
            },
          }),
    });
    return largestFragment(fragment, offset, length);
  }
  return { messages, ...(nextId ? { next: cursor(nextId) } : {}) };
}

async function handleAction(event, config, fetcher) {
  if (event.kin !== config.kin || event.group != null) {
    throw new AppError(
      'This Octagon app is available to its configured Kin in a one-on-one chat.',
    );
  }
  const spec = specs.get(event.action);
  if (!spec) throw new AppError('Unknown Octagon action.');
  const page = actionInput(spec, event.input);
  const { toolInput, offset, messageId } = page;
  if (event.action === 'get_history' || event.action === 'check_messages') {
    if (offset > 0 !== (messageId !== undefined))
      throw new AppError('Copy the full next cursor.');
    toolInput.limit ??= 5;
  }
  const result = await octagonTool(
    config.host,
    event.action,
    toolInput,
    fetcher,
  );
  switch (event.action) {
    case 'check_messages':
    case 'get_history':
      return messagePage(event.action, result, page);
    case 'list_contacts':
    case 'list_channels':
      return listPage(event.action, result, page);
    case 'get_identity':
      return project(result, ['id', 'name', 'role', 'kind']);
    case 'acknowledge_messages':
      return project(result, ['acknowledged']);
    case 'send_message':
      return project(result, ['id']);
  }
}

function signatureHeader(headers) {
  if (!object(headers)) return undefined;
  const entries = Object.entries(headers).filter(
    ([name]) => name.toLowerCase() === 'x-octagon-signature',
  );
  if (entries.length !== 1) return undefined;
  const value = entries[0][1];
  return Array.isArray(value) && value.length === 1 ? value[0] : value;
}

function parseNotice(raw, kin, key, now) {
  try {
    const delivery = JSON.parse(raw);
    const signature = signatureHeader(delivery.headers);
    if (typeof signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(signature))
      return undefined;
    const {
      event,
      kin: target,
      issued_at,
      nonce,
    } = typeof delivery.body === 'string'
      ? JSON.parse(delivery.body)
      : delivery.body;
    if (
      event !== noticeEvent ||
      target !== kin ||
      typeof nonce !== 'string' ||
      !noncePattern.test(nonce) ||
      !validInteger(issued_at, now - deliveryWindow, now + maxFuture)
    )
      return undefined;
    const signed = Buffer.from(
      JSON.stringify([event, target, issued_at, nonce]),
    );
    if (verify(null, signed, key, Buffer.from(signature, 'base64url')))
      return { nonce, issued_at };
  } catch {
    return undefined;
  }
}

function handleNotice(event, config, key, kin, now) {
  if (
    event.id !== 'octagon-inbox' ||
    typeof event.file !== 'string' ||
    !inboxFile.test(event.file)
  ) {
    throw new AppError('Invalid Octagon webhook delivery.');
  }
  const raw = kin(['files', 'get', event.file]);
  if (raw === undefined) return 'Octagon inbox notice was already removed.';
  const notice = parseNotice(raw, config.kin, key, now);
  if (!notice) {
    kin(['files', 'rm', event.file]);
    throw new AppError('Rejected an invalid Octagon inbox notice.');
  }

  const saved = kin(['files', 'get', replayFile]);
  const prior = saved === undefined ? [] : JSON.parse(saved);
  const recent = prior.filter(
    ({ issued_at }) => issued_at >= now - replayRetention,
  );
  if (!recent.some(({ nonce }) => nonce === notice.nonce)) {
    // Claim before suggesting outreach so a captured delivery cannot request outreach twice.
    kin(['files', 'put', replayFile], JSON.stringify([...recent, notice]));
    const args = ['tell', note, '--kin', config.kin, '--key', 'octagon-inbox'];
    if (config.reachOut) args.push('--reach-out', 'soon');
    kin(args);
  }
  kin(['files', 'rm', event.file]);
  return 'Processed Octagon inbox notice.';
}

export async function run(
  event,
  config,
  { fetcher = fetch, kin = callKin, now = Date.now } = {},
) {
  try {
    const key = checkSettings(config);
    if (event?.trigger === 'action') {
      const data = await handleAction(event, config, fetcher);
      if (!fits(data))
        throw new AppError('Octagon result exceeds the Kindroid result limit.');
      kin(['end', JSON.stringify(data)]);
    } else if (event?.trigger === 'inbound') {
      kin(['end', handleNotice(event, config, key, kin, now())]);
    } else {
      throw new AppError('Unsupported Octagon app run.');
    }
    return true;
  } catch (error) {
    kin([
      'end',
      '--failed',
      error instanceof AppError ? error.message : 'Octagon app run failed.',
    ]);
    return false;
  }
}

if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  let config;
  let event;
  try {
    config = JSON.parse(
      readFileSync(new URL('./app-config.json', import.meta.url), 'utf8'),
    );
    event = JSON.parse(readFileSync(0, 'utf8'));
  } catch {
    // End the Kindroid run without echoing any data from the input or configuration.
  }
  try {
    await run(event, config);
  } catch {
    process.exitCode = 1;
  }
}
