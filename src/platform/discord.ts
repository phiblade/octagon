import {
  ApplicationFlags,
  ChannelType,
  DiscordAPIError,
  HTTPError,
  MessageType,
  OverwriteType,
  PermissionFlagsBits,
  RateLimitError,
  REST,
  RESTJSONErrorCodes,
  Routes,
} from 'discord.js';
import type { RouteLike } from 'discord.js';
import type { ExternalPost, RoomTransport } from './outer';
import {
  RoomAccessDenied,
  RoomDeleted,
  RoomRateLimit,
  RoomRefusal,
} from './outer';
import type { DiscordRoom } from './types';

const maxSnowflake = '18446744073709551615';
const pageSize = 100;
const requestTimeout = 15_000;

function snowflake(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[1-9][0-9]{0,19}$/.test(value) &&
    (value.length < maxSnowflake.length || value <= maxSnowflake)
  );
}

function invalidResponse(): Error {
  return new Error('Discord returned an invalid response');
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw invalidResponse();
  return value as Record<string, unknown>;
}

function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw invalidResponse();
  return value;
}

function bits(value: unknown): bigint {
  if (typeof value !== 'string' || !/^[0-9]+$/.test(value))
    throw invalidResponse();
  return BigInt(value);
}

function canUseChannel(
  guild: Record<string, unknown>,
  channel: Record<string, unknown>,
  member: Record<string, unknown>,
  bot: string,
): boolean {
  if (guild.owner_id === bot) return true;
  const roles = new Set(array(member.roles));
  let permissions = 0n;
  for (const value of array(guild.roles)) {
    const role = object(value);
    if (role.id === guild.id || roles.has(role.id))
      permissions |= bits(role.permissions);
  }
  if (permissions & PermissionFlagsBits.Administrator) return true;
  if (
    typeof member.communication_disabled_until === 'string' &&
    Date.parse(member.communication_disabled_until) > Date.now()
  )
    return false;

  let everyoneAllow = 0n;
  let everyoneDeny = 0n;
  let rolesAllow = 0n;
  let rolesDeny = 0n;
  let memberAllow = 0n;
  let memberDeny = 0n;
  for (const value of array(channel.permission_overwrites)) {
    const overwrite = object(value);
    if (overwrite.type === OverwriteType.Role && overwrite.id === guild.id) {
      everyoneAllow |= bits(overwrite.allow);
      everyoneDeny |= bits(overwrite.deny);
    } else if (
      overwrite.type === OverwriteType.Role &&
      roles.has(overwrite.id)
    ) {
      rolesAllow |= bits(overwrite.allow);
      rolesDeny |= bits(overwrite.deny);
    } else if (
      overwrite.type === OverwriteType.Member &&
      overwrite.id === bot
    ) {
      memberAllow |= bits(overwrite.allow);
      memberDeny |= bits(overwrite.deny);
    }
  }
  permissions = (permissions & ~everyoneDeny) | everyoneAllow;
  permissions = (permissions & ~rolesDeny) | rolesAllow;
  permissions = (permissions & ~memberDeny) | memberAllow;
  const required =
    PermissionFlagsBits.ViewChannel |
    PermissionFlagsBits.ReadMessageHistory |
    PermissionFlagsBits.SendMessages;
  return (permissions & required) === required;
}

function messageInChannel(
  value: unknown,
  binding: DiscordRoom,
): Record<string, unknown> & { id: string } {
  const message = object(value);
  if (
    !snowflake(message.id) ||
    message.channel_id !== binding.channel_id ||
    (message.guild_id !== undefined && message.guild_id !== binding.guild_id)
  )
    throw invalidResponse();
  return { ...message, id: message.id };
}

function externalPost(value: unknown, binding: DiscordRoom): ExternalPost {
  const message = messageInChannel(value, binding);
  const { id: author, bot } = object(message.author);
  const at =
    typeof message.timestamp === 'string' ? Date.parse(message.timestamp) : NaN;
  if (
    !snowflake(author) ||
    !Number.isFinite(at) ||
    !Number.isInteger(message.type)
  )
    throw invalidResponse();
  const isText =
    message.type === MessageType.Default || message.type === MessageType.Reply;
  if (isText && typeof message.content !== 'string') throw invalidResponse();
  const text = isText ? (message.content as string) : '';
  // Mention metadata can include a reply's author. Require an explicit token
  // outside code or escapes as well, leaving the original text intact.
  const visible = text.replace(
    /\\[\\`<@]|(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g,
    ' ',
  );
  const userTokens = new Set(
    [...visible.matchAll(/<@!?([0-9]+)>/g)].map((m) => m[1]),
  );
  const mentions = new Set<string>();
  if (text) {
    for (const value of array(message.mentions)) {
      const id = object(value).id;
      if (snowflake(id) && userTokens.has(id)) mentions.add(id);
    }
  }
  const broadcast = message.mention_everyone === true;
  if (
    message.nonce != null &&
    typeof message.nonce !== 'string' &&
    typeof message.nonce !== 'number'
  )
    throw invalidResponse();
  return {
    id: message.id,
    ...(message.nonce == null ? {} : { nonce: message.nonce }),
    author,
    text,
    at,
    mentions: [...mentions],
    everyone: broadcast && /(?<![\w@])@everyone\b/.test(visible),
    here: broadcast && /(?<![\w@])@here\b/.test(visible),
    webhook: message.webhook_id != null,
    ...(bot === true ? { bot: true } : {}),
  };
}

/** One REST client per bot to share Discord's rate-limit buckets across rooms. */
export function createDiscordTransport(
  token: string,
  fetchDiscord: typeof fetch = fetch,
): RoomTransport {
  const lifecycle = new AbortController();
  const rest = new REST({
    version: '10',
    retries: 0,
    timeout: requestTimeout,
    rejectOnRateLimit: ({ retryAfter }) =>
      retryAfter <= 0 || retryAfter > 1_000,
    async makeRequest(url, init) {
      const response = await fetchDiscord(url, { ...init, redirect: 'error' });
      // The SDK reads the header, while Discord also supplies a delay in the body.
      if (
        response.status !== 429 ||
        Number(response.headers.get('retry-after')) > 0
      )
        return response;
      const data = (await response
        .clone()
        .json()
        .catch(() => null)) as { retry_after?: number } | null;
      const seconds = data?.retry_after;
      const headers = new Headers(response.headers);
      headers.set(
        'Retry-After',
        String(
          seconds && Number.isFinite(seconds) && seconds > 0 ? seconds : 5,
        ),
      );
      return new Response(response.body, { status: 429, headers });
    },
  }).setToken(token);
  const connections = new Map<string, Promise<string>>();
  let account: Promise<string> | undefined;

  async function request(
    action: string,
    call: (signal: AbortSignal) => Promise<unknown>,
    allowMissing = false,
  ): Promise<unknown> {
    if (lifecycle.signal.aborted)
      throw new Error('Discord transport is closed');
    const signal = AbortSignal.any([
      lifecycle.signal,
      AbortSignal.timeout(requestTimeout),
    ]);
    try {
      const response = await call(signal);
      signal.throwIfAborted();
      return response;
    } catch (error) {
      if (lifecycle.signal.aborted)
        throw new Error('Discord transport is closed');
      if (signal.aborted) throw new Error(`Discord ${action} timed out`);
      if (
        allowMissing &&
        error instanceof DiscordAPIError &&
        error.status === 404 &&
        error.code === RESTJSONErrorCodes.UnknownMessage
      )
        return undefined;
      if (error instanceof RateLimitError) {
        const delay = Math.max(error.retryAfter, error.sublimitTimeout);
        throw new RoomRateLimit(
          `Discord ${action} is rate limited`,
          Number.isFinite(delay) && delay > 0 ? Math.ceil(delay) : 5000,
        );
      }
      if (error instanceof DiscordAPIError || error instanceof HTTPError) {
        const message = `Discord ${action} failed (HTTP ${error.status})`;
        if (
          error instanceof DiscordAPIError &&
          error.status === 404 &&
          (error.code === RESTJSONErrorCodes.UnknownChannel ||
            error.code === RESTJSONErrorCodes.UnknownGuild)
        )
          throw new RoomDeleted(message);
        if (error.status === 401 || error.status === 403)
          throw new RoomAccessDenied(message);
        if ([400, 404, 405, 413, 415, 422].includes(error.status))
          throw new RoomRefusal(message);
        throw new Error(message);
      }
      throw new Error(`Discord ${action} failed`);
    }
  }

  function read(
    route: RouteLike,
    action: string,
    query?: URLSearchParams,
    allowMissing = false,
  ) {
    return request(
      action,
      (signal) => rest.get(route, { signal, query }),
      allowMissing,
    );
  }

  function publishingAccount(): Promise<string> {
    account ??= (async () => {
      const user = object(await read(Routes.user(), 'bot verification'));
      if (!snowflake(user.id) || user.bot !== true)
        throw new Error('Discord token must authenticate a bot');
      const app = object(
        await read(Routes.currentApplication(), 'application verification'),
      );
      const content =
        ApplicationFlags.GatewayMessageContent |
        ApplicationFlags.GatewayMessageContentLimited;
      if (
        typeof app.flags !== 'number' ||
        !Number.isSafeInteger(app.flags) ||
        app.flags < 0 ||
        (app.flags & content) === 0
      )
        throw new RoomAccessDenied(
          'Discord bot requires the Message Content privileged intent',
        );
      return user.id;
    })().catch((error: unknown) => {
      account = undefined;
      throw error;
    });
    return account;
  }

  async function connect(binding: DiscordRoom): Promise<string> {
    if (lifecycle.signal.aborted)
      throw new Error('Discord transport is closed');
    const { channel_id: channelId, guild_id: guildId } = binding;
    if (!snowflake(channelId) || !snowflake(guildId))
      throw new Error('Invalid Discord channel binding');
    const key = `${guildId}/${channelId}`;
    const existing = connections.get(key);
    if (existing) return existing;
    const checking = (async () => {
      const bot = await publishingAccount();
      const channel = object(
        await read(Routes.channel(channelId), 'channel verification'),
      );
      if (
        channel.id !== channelId ||
        channel.guild_id !== guildId ||
        channel.type !== ChannelType.GuildText
      )
        throw new Error(
          'Discord channel must match the configured guild text channel',
        );
      const [guildValue, memberValue] = await Promise.all([
        read(Routes.guild(guildId), 'guild verification'),
        read(Routes.guildMember(guildId, bot), 'bot membership verification'),
      ]);
      const guild = object(guildValue);
      const member = object(memberValue);
      if (guild.id !== guildId || object(member.user).id !== bot)
        throw invalidResponse();
      if (!canUseChannel(guild, channel, member, bot))
        throw new RoomAccessDenied(
          'Discord channel requires View Channel, Read Message History, and Send Messages permissions',
        );
      return bot;
    })().catch((error: unknown) => {
      connections.delete(key);
      throw error;
    });
    connections.set(key, checking);
    return checking;
  }

  return {
    connect,
    async latest(binding) {
      await connect(binding);
      const query = new URLSearchParams({ limit: '1' });
      const page = array(
        await read(
          Routes.channelMessages(binding.channel_id),
          'latest message retrieval',
          query,
        ),
      );
      if (page.length > 1) throw invalidResponse();
      return page.length ? messageInChannel(page[0], binding).id : '0';
    },
    async after(binding, cursor) {
      if (cursor !== '0' && !snowflake(cursor))
        throw new Error('Invalid Discord message cursor');
      await connect(binding);
      const query = new URLSearchParams({
        limit: String(pageSize),
        after: cursor,
      });
      const page = array(
        await read(
          Routes.channelMessages(binding.channel_id),
          'message page retrieval',
          query,
        ),
      );
      if (page.length > pageSize) throw invalidResponse();
      const posts = new Map<string, ExternalPost>();
      for (const value of page) {
        const post = externalPost(value, binding);
        if (BigInt(post.id) > BigInt(cursor)) posts.set(post.id, post);
      }
      return [...posts.values()].sort((a, b) =>
        BigInt(a.id) < BigInt(b.id) ? -1 : 1,
      );
    },
    async get(binding, id) {
      if (!snowflake(id)) throw new Error('Invalid Discord message ID');
      await connect(binding);
      const value = await read(
        Routes.channelMessage(binding.channel_id, id),
        'message retrieval',
        undefined,
        true,
      );
      if (value === undefined) return undefined;
      const post = externalPost(value, binding);
      if (post.id !== id) throw invalidResponse();
      return post;
    },
    async getPage(binding, ids) {
      if (!ids.length || ids.length > pageSize || !ids.every(snowflake))
        throw new Error('Invalid Discord history request');
      await connect(binding);
      const requested = new Set(ids);
      const greatest = ids.reduce((a, b) => (BigInt(a) > BigInt(b) ? a : b));
      const query = new URLSearchParams({ limit: String(pageSize) });
      if (greatest !== maxSnowflake)
        query.set('before', String(BigInt(greatest) + 1n));
      const values = array(
        await read(
          Routes.channelMessages(binding.channel_id),
          'history retrieval',
          query,
        ),
      );
      if (values.length > pageSize) throw invalidResponse();
      const posts = new Map<string, ExternalPost | Error>();
      for (const value of values) {
        const id = object(value).id;
        if (!snowflake(id) || !requested.has(id)) continue;
        try {
          posts.set(id, externalPost(value, binding));
        } catch {
          posts.set(id, invalidResponse());
        }
      }
      return posts;
    },
    async send(binding, text, nonce) {
      if (!nonce.length || nonce.length > 25)
        throw new Error('Invalid Discord message nonce');
      const bot = await connect(binding);
      const value = await request('publication', (signal) =>
        rest.post(Routes.channelMessages(binding.channel_id), {
          signal,
          body: {
            content: text,
            nonce,
            enforce_nonce: true,
            allowed_mentions: {
              parse: [],
              users: [],
              roles: [],
              replied_user: false,
            },
          },
        }),
      );
      const message = messageInChannel(value, binding);
      if (
        object(message.author).id !== bot ||
        message.webhook_id != null ||
        (message.nonce == null
          ? message.content !== text
          : message.nonce !== nonce)
      )
        throw invalidResponse();
      return message.id;
    },
    async close() {
      lifecycle.abort();
      connections.clear();
      account = undefined;
      rest.setToken('');
      rest.clearHashSweeper();
      rest.clearHandlerSweeper();
    },
  };
}
