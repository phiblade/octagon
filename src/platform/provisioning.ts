import { randomUUID } from 'node:crypto';
import { parse } from 'dotenv';
import { existsSync, readFileSync } from 'node:fs';
import { createTeam } from './teams';
import { cloudSessions, participantTokens } from './config';
import { editSettings } from './settings';
import { sendCloudPrompt } from './cloud';
import {
  BeforeLaunchError,
  checkCheckout,
  checkLaunch,
  cloudModel,
  commandFor,
  launchCloud,
  type Launch,
} from './cloud-launch';
import {
  WorkspaceEnrollment,
  SetupError,
  sha,
  type Identity,
} from './enrollment';
import type { Operation, Progress } from './team-operator';
import type { PlatformDatabase } from './database';
import type { PlatformConfig } from './types';

type Job = Launch &
  Identity & {
    local: string;
    steer?: string;
    session?: string;
    actualModel?: string;
    digest?: string;
    state:
      'reserved' | 'launching' | 'waiting' | 'verifying' | 'ready' | 'mismatch';
    reason?: string;
  };

type Live = {
  storage: PlatformDatabase;
  config: PlatformConfig;
  env: NodeJS.ProcessEnv;
  enrollment: WorkspaceEnrollment;
  publish: (config: PlatformConfig, actor?: string) => void;
};

export class Provisioning {
  private readonly running = new Map<string, Promise<void>>();
  private readonly queue: (() => void)[] = [];
  private active = 0;
  private readonly stop = new AbortController();

  constructor(private readonly live: Live) {
    live.storage.db.exec(`CREATE TABLE IF NOT EXISTS platform_provisioning(
      actor TEXT PRIMARY KEY, team TEXT NOT NULL, session TEXT UNIQUE, digest TEXT UNIQUE,
      job TEXT NOT NULL CHECK(json_valid(job))
    ) STRICT`);
  }

  async close() {
    this.stop.abort();
    await Promise.allSettled(this.running.values());
  }

  private save(job: Job, insert = false) {
    const values = [
      job.team,
      job.session ?? null,
      job.digest ?? null,
      JSON.stringify(job),
      job.id,
    ];
    this.live.storage.db
      .prepare(
        insert
          ? 'INSERT INTO platform_provisioning(team,session,digest,job,actor) VALUES(?,?,?,?,?)'
          : 'UPDATE platform_provisioning SET team=?,session=?,digest=?,job=? WHERE actor=?',
      )
      .run(...values);
  }

  private check(job: Job) {
    const { config, env } = this.live;
    const person = config.participants[job.id];
    const project = config.projects[job.team];
    if (
      !person ||
      person.kind !== 'agent' ||
      person.role !== job.role ||
      sha(env[person.token_env] ?? '') !== job.local ||
      project?.repo !== job.repo ||
      !config.teams[job.team]?.includes(job.id) ||
      !config.channels[job.team]?.members.includes(job.id) ||
      (job.state === 'ready'
        ? person.runtime.type !== job.provider ||
          person.runtime.session_id !== job.session ||
          person.runtime.token_sha256 !== job.digest
        : person.runtime.type !== 'manual')
    )
      throw new Error(
        'Configuration changed for @' +
          job.id +
          '. Reconcile the project before resuming.',
      );
  }

  private create(input: Extract<Operation, { action: 'create' }>) {
    const { storage, env } = this.live;
    const file = env.OCTAGON_ENV_FILE ?? '.env';
    const jobs: Job[] = [];
    let compiled!: PlatformConfig;
    const loaded = existsSync(file) ? parse(readFileSync(file)) : {};
    createTeam(input, file, {
      storage,
      env,
      reserve: (plan, config, credentials) => {
        compiled = config;
        for (const { id, position, token_env } of plan.assignments) {
          if (loaded[token_env] !== undefined)
            throw new Error(
              'Token name already present in environment file: ' + token_env,
            );
          const { role, provider, model } = plan.project[position]!;
          const job: Job = {
            id,
            role,
            provider,
            model,
            team: input.team,
            repo: input.repo,
            checkout: input.checkout,
            attempt: randomUUID(),
            state: 'reserved',
            environment:
              provider === 'codex_cloud'
                ? (input.codexEnv ?? '')
                : 'hosted default',
            steer: provider === 'codex_cloud' ? input.steerCommand : undefined,
            local: input.preview ? '' : sha(credentials[token_env]!),
          };
          checkLaunch(job);
          if (!input.preview) this.save(job, true);
          jobs.push(job);
        }
        if (!input.preview) participantTokens(config, credentials);
      },
    });
    if (!input.preview) this.live.publish(compiled);
    return jobs;
  }

  async run(input: Operation): Promise<Progress> {
    if (input.action === 'create' && !input.preview)
      await checkCheckout(input.checkout, input.repo, input.steerCommand);
    if (this.stop.signal.aborted) throw new Error('Service stopping');
    const { team } = input;
    const jobs: Job[] =
      input.action === 'create'
        ? this.create(input)
        : this.live.storage.db
            .prepare(
              'SELECT job FROM platform_provisioning WHERE team=? ORDER BY rowid',
            )
            .all(team)
            .map((r) => JSON.parse(String(r.job)));
    if (!jobs.length) throw new Error('No provisioning record for #' + team);
    if (input.action === 'resume') {
      if (input.agent && !jobs.some((j) => j.id === input.agent))
        throw new Error('Unknown project agent');
      if (
        (input.session || input.noSession) &&
        (!input.agent || (input.session && input.noSession))
      )
        throw new Error(
          'Select one uncertain launch with --agent and either --session or --confirm-no-session',
        );
      for (const job of jobs) {
        if (input.agent && job.id !== input.agent) continue;
        this.check(job);
        if (this.running.has(job.id))
          throw new Error('@' + job.id + ' is still provisioning');
        if (input.session || input.noSession) {
          if (job.state !== 'launching' || job.session)
            throw new Error('Only an uncertain launch can be reconciled');
          if (input.session) this.record(job, input.session);
          else {
            job.state = 'reserved';
            job.attempt = randomUUID();
            delete job.digest;
          }
        }
        if (job.state === 'reserved') {
          if (input.checkout) job.checkout = input.checkout;
          if (input.codexEnv && job.provider === 'codex_cloud')
            job.environment = input.codexEnv;
        }
      }
    }
    const preview = input.action === 'create' && input.preview;
    if (input.action !== 'status' && !preview) {
      for (const job of jobs) {
        if (input.action === 'resume' && input.agent && job.id !== input.agent)
          continue;
        if (['ready', 'launching', 'mismatch'].includes(job.state)) continue;
        this.save(job);
        const work = this.schedule(job, input.action === 'create')
          .catch((error) => {
            // Never log provider output, credentials or enrollment challenges.
            if (!this.stop.signal.aborted) {
              if (error instanceof BeforeLaunchError && !job.session)
                job.state = 'reserved';
              job.reason =
                job.state === 'mismatch'
                  ? 'Provider reported a different model.'
                  : error instanceof BeforeLaunchError ||
                      error instanceof SetupError
                    ? error.message
                    : job.state === 'launching'
                      ? 'Check the provider before retrying. Supply --session ID or --confirm-no-session.'
                      : job.state === 'reserved'
                        ? 'Check the clean checkout and steering helper.'
                        : 'Check provider access, relay networking, Python 3 and the project checkout. Resume to retry the same session.';
              this.save(job);
            }
          })
          .finally(() => this.running.delete(job.id));
        this.running.set(job.id, work);
      }
    }
    return {
      team,
      repo: jobs[0].repo,
      agents: jobs.map((j) => ({
        id: j.id,
        role: j.role,
        provider: j.provider,
        model: j.model,
        environment: j.environment,
        state: preview ? 'preview' : j.state,
        session: j.session,
        actualModel: j.actualModel,
        reason: this.live.enrollment.progress(j.id) ?? j.reason,
        busy: this.running.has(j.id),
      })),
    };
  }

  // Reserve the entire team together, but bound the number of simultaneous
  // provider processes even when several teams are being installed.
  private async schedule(job: Job, checked: boolean) {
    if (this.active >= 3) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
      checked = false;
    } else this.active++;
    try {
      this.stop.signal.throwIfAborted();
      if (!job.session && !checked)
        await checkCheckout(job.checkout, job.repo, job.steer);
      this.stop.signal.throwIfAborted();
      await this.start(job);
    } finally {
      const next = this.queue.shift();
      if (next) next();
      else this.active--;
    }
  }

  private record(job: Job, session: string, observed?: string) {
    if (
      !cloudSessions[job.provider].safeParse(session).success ||
      Object.values(this.live.config.participants).some(
        ({ runtime }) =>
          'session_id' in runtime && runtime.session_id === session,
      )
    )
      throw new Error('Invalid or already paired provider session');
    const mismatch =
      job.state === 'mismatch' ||
      (observed &&
        cloudModel(job.provider, observed) !==
          cloudModel(job.provider, job.model));
    const updated: Job = {
      ...job,
      session,
      actualModel: observed,
      state: mismatch
        ? 'mismatch'
        : job.state === 'verifying'
          ? 'verifying'
          : 'waiting',
    };
    this.save(updated);
    Object.assign(job, updated);
    if (mismatch) throw new Error('Provider reported a different model');
  }

  private async start(job: Job) {
    const { storage, enrollment, env } = this.live;
    const signal = AbortSignal.any([
      this.stop.signal,
      AbortSignal.timeout(1200000),
    ]);
    delete job.reason;
    if (!job.session) {
      job.state = 'launching';
    }
    this.save(job);
    const command = commandFor(job.provider);
    const resume = (prompt: string) =>
      sendCloudPrompt(
        {
          type: job.provider,
          session_id: job.session!,
          command,
          model: cloudModel(job.provider, job.model),
        },
        prompt,
        signal,
        (model) => {
          if (
            typeof model === 'string' &&
            /^[A-Za-z0-9_.:-]{1,150}$/.test(model)
          )
            this.record(job, job.session!, model);
        },
      );
    if (!job.digest || !job.session) {
      await enrollment.run(
        job,
        {
          prepare: (digest) => {
            for (const { runtime, token_env } of Object.values(
              this.live.config.participants,
            )) {
              if (
                ('token_sha256' in runtime &&
                  runtime.token_sha256 === digest) ||
                sha(env[token_env]!) === digest
              )
                throw new Error('Credential already in use');
            }
            this.save({ ...job, digest });
            job.digest = digest;
          },
        },
        job.session
          ? resume
          : (prompt) =>
              launchCloud(job, prompt, signal, (id, model) =>
                this.record(job, id, model),
              ),
        signal,
      );
    }
    if (job.state === 'mismatch' || !job.session || !job.digest)
      throw new Error('Unverified provider session');
    job.state = 'verifying';
    this.save(job);
    await enrollment.run(job, { hash: job.digest }, resume, signal);
    this.check(job);
    const session_id = job.session,
      token_sha256 = job.digest;
    let next!: PlatformConfig;
    editSettings(
      (document) => {
        document.participants[job.id].runtime =
          job.provider === 'codex_cloud'
            ? {
                type: job.provider,
                session_id,
                token_sha256,
                command,
                steer_command: job.steer,
              }
            : { type: job.provider, session_id, token_sha256, command };
        this.save({ ...job, state: 'ready' });
      },
      {
        storage,
        validated: (config) => {
          participantTokens(config, env);
          next = config;
        },
      },
    );
    job.state = 'ready';
    this.live.publish(next, job.id);
  }
}
