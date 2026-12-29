import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { z } from 'zod';
import { workerEnvironment } from '../octagon/gpt-plan';

const reportSchema = z.object({
  threads: z.array(
    z.object({
      id: z.guid(),
      name: z.string().nullable(),
      archived: z.boolean(),
      origin: z.string().nullable(),
      updatedAt: z.int(),
      model: z.string().nullable(),
      effort: z.string().nullable(),
      status: z.object({
        type: z.string(),
        activeFlags: z.array(z.string()).optional(),
      }),
      turn: z
        .object({ id: z.string().min(1), startedAt: z.int().nullable() })
        .nullable(),
    }),
  ),
  usage: z
    .object({
      windows: z
        .array(
          z
            .object({
              used_percent: z.number(),
              window_minutes: z.int().nullable(),
              resets_at: z.int().nullable(),
            })
            .nullable(),
        )
        .nullable(),
      creditsMicros: z.record(z.string(), z.int()),
    })
    .nullable(),
});

type Thread = z.infer<typeof reportSchema>['threads'][number];

function activity(thread: Thread) {
  if (thread.status.type === 'active') {
    const flags = thread.status.activeFlags ?? [];
    if (flags.includes('waitingOnApproval')) return 'approval';
    if (flags.includes('waitingOnUserInput')) return 'input';
    return thread.turn ? 'running' : 'unconfirmed';
  }
  if (thread.status.type === 'idle') return 'idle';
  return thread.status.type === 'systemError' ? 'error' : 'unknown';
}

// Never print a cloud-provided escape sequence or let a title add a row.
function cell(text: string, length: number) {
  const chars = Array.from(
    text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim(),
  );
  const value =
    chars.length > length
      ? chars.slice(0, length - 1).join('') + '…'
      : chars.join('');
  return value.padEnd(length);
}

function elapsed(t: number, now: number) {
  const minutes = Math.max(0, Math.floor((now - t) / 60));
  if (!minutes) return '<1m';
  if (minutes < 60) return minutes + 'm';
  if (minutes < 1440)
    return Math.floor(minutes / 60) + 'h ' + (minutes % 60) + 'm';
  return Math.floor(minutes / 1440) + 'd';
}

export function formatAudit(
  raw: unknown,
  options: { all?: boolean; active?: boolean; json?: boolean },
  now = Math.floor(Date.now() / 1000),
) {
  const { threads, usage } = reportSchema.parse(raw);
  const allowance = (usage?.windows ?? []).flatMap((w) =>
    w
      ? [
          {
            minutes: w.window_minutes,
            remainingPercent: Math.max(0, Math.min(100, 100 - w.used_percent)),
            resetsAt: w.resets_at,
          },
        ]
      : [],
  );
  const priority = [
    'running',
    'approval',
    'input',
    'unconfirmed',
    'error',
    'unknown',
    'idle',
  ];
  const rows = threads
    .map((t) => ({
      ...t,
      state: activity(t),
      estimatedCredits:
        usage?.creditsMicros[t.id] == null
          ? null
          : usage.creditsMicros[t.id] / 1_000_000,
    }))
    .sort(
      (a, b) =>
        priority.indexOf(a.state) - priority.indexOf(b.state) ||
        Number(a.archived) - Number(b.archived) ||
        b.updatedAt - a.updatedAt,
    );
  const summary = {
    current: rows.filter((t) => !t.archived).length,
    archived: rows.filter((t) => t.archived).length,
    running: rows.filter((t) => t.state === 'running').length,
    waiting: rows.filter((t) => t.state === 'approval' || t.state === 'input')
      .length,
    uncertain: rows.filter((t) =>
      ['unknown', 'unconfirmed', 'error'].includes(t.state),
    ).length,
  };
  // Always surface activity and uncertainty, even in the archive.
  const visible = rows.filter(
    (t) =>
      t.state !== 'idle' || (!options.active && (options.all || !t.archived)),
  );
  if (options.json)
    return JSON.stringify(
      { asOf: now, summary, allowance, threads: visible },
      null,
      2,
    );
  const out = [
    'Codex Cloud  ·  ' + new Date(now * 1000).toLocaleString(),
    [
      summary.current + ' current',
      summary.archived + ' archived',
      summary.running + ' running',
      summary.waiting + ' waiting',
      summary.uncertain + ' uncertain',
    ].join('  ·  '),
  ];
  for (const w of allowance) {
    const period =
      w.minutes === 10080
        ? 'Weekly'
        : w.minutes
          ? w.minutes + ' min'
          : 'Account';
    out.push(
      period +
        ' allowance remaining  ' +
        Number(w.remainingPercent.toFixed(2)) +
        '%' +
        (w.resetsAt
          ? '  ·  resets ' + new Date(w.resetsAt * 1000).toLocaleString()
          : ''),
    );
  }
  if (!allowance.length) out.push('Account allowance unavailable');
  const priced = visible.some((t) => t.estimatedCredits !== null);
  out.push(
    priced
      ? 'Credits are lifetime estimates. — means unavailable.'
      : 'Per-thread credit estimates unavailable.',
  );
  if (!visible.length) return out.join('\n');
  out.push(
    '',
    'State        Thread                   Model                  Since     ID        ' +
      (priced ? 'Credits  ' : '') +
      'Origin',
  );
  for (const t of visible) {
    const name =
      (t.archived ? '[A] ' : '') +
      (t.name && t.name !== t.id ? t.name : '(untitled)');
    const model = [t.model, t.effort].filter(Boolean).join(' ') || '—';
    const time = t.turn?.startedAt ?? (t.state === 'idle' ? t.updatedAt : null);
    const credits =
      t.estimatedCredits == null
        ? '—'
        : t.estimatedCredits > 0 && t.estimatedCredits < 0.001
          ? '<0.001'
          : String(Number(t.estimatedCredits.toFixed(3)));
    out.push(
      [
        cell(t.state, 12),
        cell(name, 24),
        cell(model, 22),
        cell(time ? elapsed(time, now) : '—', 9),
        cell(t.id.slice(0, 8), 9),
        ...(priced ? [cell(credits, 8)] : []),
        cell(t.origin ?? '—', 28),
      ]
        .join(' ')
        .trimEnd(),
    );
  }
  out.push(
    '',
    'Since shows turn age when running and time since update when idle. [A] means archived.',
  );
  return out.join('\n');
}

async function main() {
  const { values } = parseArgs({
    options: {
      all: { type: 'boolean' },
      active: { type: 'boolean' },
      json: { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  if (values.help || (values.all && values.active)) {
    if (!values.help) process.exitCode = 1;
    return console.log(
      'npm run agents -- [--active | --all] [--json]\nShow Codex Cloud threads. --active hides idle rows. --all includes archived idle threads.',
    );
  }
  const command =
    process.env.OCTAGON_CODEX_AUDIT_COMMAND ??
    join(homedir(), 'opt', 'octagon-codex-cloud', 'octagon-audit');
  try {
    const { stdout } = await promisify(execFile)(command, [], {
      cwd: homedir(),
      env: workerEnvironment({}),
      timeout: 80000,
      maxBuffer: 32 * 1024 * 1024,
    });
    console.log(formatAudit(JSON.parse(stdout), values));
  } catch (err) {
    throw new Error(
      (err as NodeJS.ErrnoException).code === 'ENOENT'
        ? 'Install the audit helper with integrations/codex-cloud/build.sh or set OCTAGON_CODEX_AUDIT_COMMAND.'
        : 'Cloud inventory unavailable. Check the helper, network and Codex CLI sign-in.',
    );
  }
}

if (require.main === module)
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
