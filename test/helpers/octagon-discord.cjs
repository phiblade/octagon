const { EventEmitter } = require('node:events');
const { Events } = require('discord.js');

const tick = () => new Promise((resolve) => setImmediate(resolve));

function gate() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function discordMessage(id = '100', extra = {}) {
  return {
    id,
    channelId: '800',
    content: 'Hello',
    author: { id: '200', username: 'Human', globalName: 'Global' },
    member: { displayName: 'Room Name' },
    createdTimestamp: 0,
    editedTimestamp: null,
    nonce: null,
    embeds: [],
    partial: false,
    inGuild: () => true,
    ...extra,
  };
}

class DiscordClient extends EventEmitter {
  constructor(id) {
    super();
    this.user = { id };
    this.online = true;
    this.permissions = true;
    this.history = [];
    this.fetches = [];
    this.posts = [];
    this.destroyed = false;
    this.onHistory = async (options) =>
      this.history
        .filter((m) => !options.before || BigInt(m.id) < BigInt(options.before))
        .sort((a, b) => (BigInt(a.id) > BigInt(b.id) ? -1 : 1))
        .slice(0, options.limit);
    this.onPost = async (options) =>
      discordMessage(
        String(100000n + BigInt(id) * 1000n + BigInt(this.posts.length)),
        {
          author: { id, username: 'agent' },
          member: null,
          content: options.content,
          nonce: options.nonce,
        },
      );
    this.channel = {
      name: 'the-bar',
      isTextBased: () => true,
      isDMBased: () => false,
      isThread: () => false,
      permissionsFor: () => ({ has: () => this.permissions }),
      send: async (options) => {
        this.posts.push(options);
        return this.onPost(options);
      },
      messages: {
        fetch: async (options) => {
          this.fetches.push(options);
          const rows = await this.onHistory(options);
          return new Map(rows.map((m) => [m.id, m]));
        },
      },
    };
    this.channels = { fetch: async () => this.channel };
  }

  isReady() {
    return this.online;
  }

  async login(token) {
    this.token = token;
    this.online = true;
    this.emit(Events.ClientReady);
    return token;
  }

  async destroy() {
    this.online = false;
    this.destroyed = true;
  }
}

function clients(c) {
  return Object.fromEntries(
    Object.entries(c.agents).map(([id, k]) => [
      id,
      new DiscordClient(k.discord_bot_id),
    ]),
  );
}

module.exports = { clients, DiscordClient, discordMessage, tick, gate };
