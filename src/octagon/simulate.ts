import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseConfig, validateConfig } from './config';
import { RoomStore } from './store';
import { OctagonRoom, Transports } from './runtime';
import { FakeClock, FakeDiscord, FakeKin } from '../native/fakes';

/** Disposable SQLite and fake APIs only. Never resolves credentials or loads .env. */
export async function simulate(
  write: (line: string) => void = console.log,
): Promise<void> {
  const c = parseConfig(
    readFileSync(join(__dirname, '../../octagon.example.yaml'), 'utf8'),
  );
  const template = structuredClone(c.agents.syzygy);
  c.agents = {};
  for (const [index, id] of ['syzygy', 'mara', 'narrator'].entries())
    c.agents[id] = {
      ...structuredClone(template),
      agent: { id: 'fake-' + id },
      discord_bot_id: String(900 + index),
      role: index === 0 ? 'host' : index === 2 ? 'narrator' : 'participant',
      proactive: {
        enabled: index === 0,
        period_seconds: [30, 30],
        event_pushback_seconds: 2,
      },
    };
  c.response.queue.initial_order = ['syzygy', 'mara'];
  for (const [index, phase] of (
    ['initial', 'settlement', 'reflection'] as const
  ).entries())
    c.response.curves[phase] = {
      base_seconds: 5 + index,
      max_discount_seconds: 2,
      shape: 1,
      fuzz_seconds: 0,
    };
  const config = validateConfig(c),
    clock = new FakeClock();
  const origin = Date.UTC(2026, 9, 22, 19, 0);
  clock.advance(origin);
  const folder = mkdtempSync(join(tmpdir(), 'octagon-simulation-'));
  const store = new RoomStore(
    join(folder, 'room.sqlite'),
    config,
    () => clock.now(),
    () => 0.5,
  );
  const scripts: Record<string, string[]> = {
    syzygy: [
      'next.',
      'The hearth is warm. Come in out of the rain.',
      'Who has a story for a quiet evening?',
      'done.',
    ],
    mara: ['done.', 'next.', 'done.'],
    narrator: [],
  };
  let messageId = 100000n;
  const stamp = () =>
    ((clock.now() - origin) / 1000).toFixed(1).padStart(5) + 's';
  const apis: Record<string, Transports> = {};
  for (const id of Object.keys(c.agents)) {
    const kin = new FakeKin(),
      discord = new FakeDiscord(clock);
    kin.onSend = async (batch) => {
      const reply = scripts[id].shift() ?? 'done.';
      const op = store.exchange(batch.id);
      write(
        `${stamp()} ${id}: ids=[${op.members.map((m) => m.messageId).join(',')}] footer="${batch.payload.split('\n').at(-1)}" -> ${reply}`,
      );
      return { text: reply };
    };
    discord.onPost = async (chunk) => {
      const result = { messageId: String(messageId++) };
      discord.posts.push({
        ...result,
        nonce: chunk.nonce,
        content: chunk.content,
        at: clock.now(),
      });
      write(`${stamp()} public ${id}: ${chunk.content}`);
      return result;
    };
    apis[id] = { kin, discord };
  }
  const room = new OctagonRoom(store, apis, clock);
  write(
    'Offline Octagon simulation: two participants, an inactive proactive-only narrator, accelerated fake clock.',
  );
  write(
    'Simulation timing: 5/6/7-second curves, no fuzz, 30-second proactive period, 2-second event pushback.',
  );
  try {
    room.ingest({
      id: '100',
      channelId: config.room.discord_channel_id,
      authorId: '200',
      speaker: 'Traveler',
      content: 'Is there room by the fire?',
      timestamp: clock.now(),
    });
    await room.settled();
    write(`${stamp()} Traveler enters; queue=${store.queue().join(' > ')}`);
    let prior = store.queue().join(' > ');
    for (let step = 0; step < 90; step++) {
      clock.advance(1000);
      await room.settled();
      const queue = store.queue().join(' > ');
      if (queue !== prior) {
        write(`${stamp()} queue=${queue}`);
        prior = queue;
      }
    }
    for (const id of Object.keys(c.agents)) {
      const counts = store.counts(id),
        cycle = store.cycle(id);
      write(
        `final ${id}: cached=${counts.cached} pending=${counts.pending} reactive=${cycle.due === null ? 'dormant' : 'armed'} proactive=${cycle.proactiveDue === null ? 'disabled' : 'armed'}`,
      );
    }
  } finally {
    await room.stop();
    store.close();
    rmSync(folder, { recursive: true, force: true });
  }
}

if (require.main === module)
  simulate().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
