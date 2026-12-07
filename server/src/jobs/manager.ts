import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Worker } from 'node:worker_threads';
import type { AppContext } from '../context.js';
import { getSettings } from '../context.js';
import { now, type Row } from '../db.js';
import { badRequest, conflict, forbidden, notFound } from '../http/errors.js';
import { hasPerm, loadUser, type SessionUser } from '../auth.js';
import { audit } from '../audit.js';
import { validateCustomization } from '../ipa/customize.js';
import { errInfo, logger } from '../diag.js';
import { FINAL_STAGES, type JobOptions, type JobReport, type JobStage, type PipelineInput } from './pipeline.js';

export interface CreateJobInput {
  ipaIds: number[];
  certificateId: number;
  profileIds: number[];
  options: Omit<JobOptions, 'profileIds'>;
  iconUploadId?: string;
}

const log = logger('jobs');

interface Running {
  worker: Worker;
  startedAt: number;
  stage: string;
  heartbeat: NodeJS.Timeout;
  cancelFlag: Int32Array;
  timer: NodeJS.Timeout;
  userId: number;
}

function jobView(r: Row) {
  return {
    id: r.id,
    userId: r.user_id,
    username: r.username as string | undefined,
    batchId: r.batch_id,
    ipaId: r.ipa_id,
    ipaLabel: r.ipa_label as string | undefined,
    certificateId: r.certificate_id,
    profileId: r.profile_id,
    options: JSON.parse(r.options) as JobOptions,
    status: r.status as JobStage,
    stage: r.stage as string | null,
    progress: r.progress,
    error: r.error,
    warnings: JSON.parse(r.warnings) as string[],
    report: JSON.parse(r.report) as Partial<JobReport>,
    outputName: r.output_name,
    outputSize: r.output_size,
    outputSha256: r.output_sha256,
    hasOutput: !!r.output_path && fs.existsSync(r.output_path),
    attempts: r.attempts,
    cancelRequested: !!r.cancel_requested,
    deviceTested: !!r.device_tested,
    createdAt: r.created_at,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
  };
}
export type JobView = ReturnType<typeof jobView>;

const SELECT = 'SELECT j.*, u.username, i.label AS ipa_label FROM jobs j JOIN users u ON u.id = j.user_id LEFT JOIN ipas i ON i.id = j.ipa_id';

/** Persistent job queue. Jobs run in worker threads and survive client disconnects. */
export class JobManager extends EventEmitter {
  private running = new Map<number, Running>();
  private ticking = false;
  private stopping = false;
  private interval: NodeJS.Timeout | null = null;

  constructor(private ctx: AppContext) {
    super();
    this.setMaxListeners(1000);
  }

  get assetsDir() {
    return path.join(this.ctx.cfg.paths.temp, 'job-assets');
  }

  start() {
    // Jobs that were mid-flight when the server stopped cannot be resumed safely: their temp state is gone.
    const interrupted = this.ctx.db.all(`SELECT id, user_id FROM jobs WHERE status NOT IN ('queued','completed','failed','cancelled')`);
    for (const j of interrupted) {
      this.ctx.db.run("UPDATE jobs SET status = 'failed', stage = NULL, error = ?, finished_at = ? WHERE id = ?", 'The server stopped while this job was running. Retry the job to run it again.', now(), j.id);
      this.event(j.id, 'error', 'Interrupted by a server restart');
      log.warn('a job was interrupted by a server restart and marked failed', { job: j.id, user: j.user_id });
    }
    log.info('job queue started', { interrupted: interrupted.length, concurrency: this.ctx.cfg.limits.jobConcurrency, timeoutMin: this.ctx.cfg.limits.jobTimeoutMinutes });
    this.ctx.db.run("UPDATE jobs SET status = 'cancelled', finished_at = ? WHERE status = 'queued' AND cancel_requested = 1", now());
    fs.mkdirSync(this.assetsDir, { recursive: true });
    this.interval = setInterval(() => void this.tick(), 2000);
    void this.tick();
  }

  async stop() {
    this.stopping = true;
    if (this.interval) clearInterval(this.interval);
    for (const [id, r] of this.running) {
      log.warn('shutting down with a job still running; it is marked failed', { job: id, stage: r.stage, elapsedMs: Date.now() - r.startedAt });
      Atomics.store(r.cancelFlag, 0, 1);
      await r.worker.terminate().catch((e) => log.error('terminating a worker during shutdown failed', { job: id, err: errInfo(e) }));
      clearTimeout(r.timer);
      clearInterval(r.heartbeat);
      this.ctx.db.run("UPDATE jobs SET status = 'failed', error = ?, finished_at = ? WHERE id = ?", 'The server was shut down while this job was running', now(), id);
    }
    this.running.clear();
  }

  private event(jobId: number, level: 'info' | 'warn' | 'error', message: string) {
    this.ctx.db.run('INSERT INTO job_events (job_id, ts, level, message) VALUES (?, ?, ?, ?)', jobId, now(), level, message.slice(0, 2000));
  }

  private publish(jobId: number) {
    const r = this.ctx.db.get(`${SELECT} WHERE j.id = ?`, jobId);
    if (r) this.emit('job', jobView(r));
  }

  // ------------------------------------------------------------ create

  async create(user: SessionUser, input: CreateJobInput) {
    if (!hasPerm(user, 'sign.personal') && !hasPerm(user, 'sign.assigned')) throw forbidden();
    if (!input.ipaIds.length || input.ipaIds.length > 50) throw badRequest('Select between 1 and 50 IPAs');
    if (!input.profileIds.length) throw badRequest('Select a provisioning profile');
    const cred = this.ctx.credentials;
    if (!cred.canUse(user, 'certificate', input.certificateId)) throw forbidden('You cannot use this certificate');
    for (const pid of input.profileIds) if (!cred.canUse(user, 'profile', pid)) throw forbidden('You cannot use this profile');
    const o = input.options;
    if (o.customize && Object.keys(o.customize).length && !hasPerm(user, 'customize.use')) throw forbidden('Your role cannot customize apps');
    if (o.tweakIds?.length && !hasPerm(user, 'tweak.use')) throw forbidden('Your role cannot inject tweaks');
    if (o.customize) {
      const problems = validateCustomization({ ...o.customize, iconPng: undefined });
      if (problems.length) throw badRequest(problems.join('; '));
    }
    if (o.deviceUdid && !/^[0-9A-Fa-f-]{24,40}$/.test(o.deviceUdid)) throw badRequest('The device UDID does not look valid');

    const ipas = input.ipaIds.map((id) => this.ctx.ipas.get(user, id));
    const problems: string[] = [];
    const warnings: string[] = [];
    for (const ipa of ipas) {
      const targetId = o.customize?.bundleId || ipa.bundleId;
      const pair = cred.checkPair(input.certificateId, input.profileIds, ipas.length === 1 || o.customize?.bundleId ? targetId : null);
      problems.push(...pair.problems.map((p) => (ipas.length > 1 ? `${ipa.label}: ${p}` : p)));
      warnings.push(...pair.warnings);
      if (ipa.encrypted) problems.push(`${ipa.label} contains FairPlay-encrypted executables (${ipa.inspection.encryptedBinaries.join(', ')}); it cannot be signed. Use a decrypted IPA.`);
      if (o.tweakIds?.length) {
        const sel = this.ctx.tweaks.checkSelection(user, o.tweakIds, { archs: ipa.archs, bundleId: targetId ?? '', encrypted: ipa.encrypted });
        problems.push(...sel.problems);
        warnings.push(...sel.warnings);
      }
    }
    if (problems.length) throw badRequest('The job cannot be started', { problems: [...new Set(problems)], warnings: [...new Set(warnings)] });

    let iconPath: string | undefined;
    if (input.iconUploadId) {
      const icon = this.ctx.uploads.takeBuffer(user, input.iconUploadId, ['icon']);
      const p = validateCustomization({ iconPng: icon.data });
      if (p.length) throw badRequest(p.join('; '));
      iconPath = path.join(this.assetsDir, `${crypto.randomUUID()}.png`);
      fs.writeFileSync(iconPath, icon.data);
    }
    const options: JobOptions = { ...o, profileIds: input.profileIds, customize: o.customize || iconPath ? { ...(o.customize ?? {}), ...(iconPath ? { iconPath } : {}) } : undefined };
    const batchId = ipas.length > 1 ? crypto.randomUUID() : null;
    const ids: number[] = [];
    this.ctx.db.tx(() => {
      for (const ipa of ipas) {
        const id = this.ctx.db.run(
          'INSERT INTO jobs (user_id, batch_id, ipa_id, certificate_id, profile_id, options, status, progress, warnings, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)',
          user.id, batchId, ipa.id, input.certificateId, input.profileIds[0], JSON.stringify(options), 'queued', JSON.stringify([...new Set(warnings)]), now(),
        ).lastInsertRowid;
        ids.push(id);
        this.event(id, 'info', `Queued by ${user.username}`);
      }
    });
    audit(this.ctx.db, { id: user.id, username: user.username }, 'job.create', { type: 'job', id: ids.join(',') }, {
      ipaIds: input.ipaIds, certificateId: input.certificateId, profileIds: input.profileIds, tweaks: o.tweakIds ?? [], customize: o.customize ? Object.keys(o.customize) : [],
    });
    for (const id of ids) this.publish(id);
    void this.tick();
    return { jobIds: ids, batchId, warnings: [...new Set(warnings)] };
  }

  // ------------------------------------------------------------ queries

  private row(user: SessionUser, id: number, admin = false): Row {
    const r = this.ctx.db.get(`${SELECT} WHERE j.id = ?`, id);
    if (!r) throw notFound('Job');
    if (r.user_id !== user.id && !(admin && hasPerm(user, 'admin.jobs'))) throw forbidden();
    return r;
  }

  get(user: SessionUser, id: number) {
    const r = this.row(user, id, true);
    const events = this.ctx.db.all('SELECT ts, level, message FROM job_events WHERE job_id = ? ORDER BY id', id);
    return { ...jobView(r), events };
  }

  list(user: SessionUser, q: { status?: string; all?: boolean; limit?: number; batchId?: string }) {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (q.all) {
      if (!hasPerm(user, 'admin.jobs')) throw forbidden();
    } else {
      where.push('j.user_id = ?');
      params.push(user.id);
    }
    if (q.status === 'active') where.push("j.status NOT IN ('completed','failed','cancelled')");
    else if (q.status) {
      where.push('j.status = ?');
      params.push(q.status);
    }
    if (q.batchId) {
      where.push('j.batch_id = ?');
      params.push(q.batchId);
    }
    const limit = Math.min(Math.max(q.limit ?? 100, 1), 500);
    return this.ctx.db.all(`${SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY j.id DESC LIMIT ${limit}`, ...params).map(jobView);
  }

  outputFile(user: SessionUser, id: number) {
    const r = this.row(user, id);
    if (r.status !== 'completed' || !r.output_path || !fs.existsSync(r.output_path)) throw notFound('Signed IPA');
    return { path: r.output_path as string, name: r.output_name as string, size: r.output_size as number, userId: r.user_id as number };
  }

  outputFileForToken(jobId: number) {
    const r = this.ctx.db.get('SELECT * FROM jobs WHERE id = ?', jobId);
    if (!r || r.status !== 'completed' || !r.output_path || !fs.existsSync(r.output_path)) return null;
    return { path: r.output_path as string, name: r.output_name as string, size: r.output_size as number, report: JSON.parse(r.report) as JobReport, ipaId: r.ipa_id as number };
  }

  // ------------------------------------------------------------ control

  cancel(user: SessionUser, id: number) {
    const r = this.row(user, id, true);
    if (FINAL_STAGES.includes(r.status)) throw conflict('The job has already finished');
    this.ctx.db.run('UPDATE jobs SET cancel_requested = 1 WHERE id = ?', id);
    const run = this.running.get(id);
    if (run) {
      Atomics.store(run.cancelFlag, 0, 1);
      // A stage that does not reach a cancellation point within 15 s is stopped hard.
      setTimeout(() => {
        if (this.running.get(id) === run) {
          log.warn('the stage did not reach a cancellation point within 15 s; stopping the worker', { job: id, stage: run.stage });
          this.safeFinish(id, 'cancelled', { error: 'Cancelled' }, true);
        }
      }, 15000).unref();
    } else {
      this.ctx.db.run("UPDATE jobs SET status = 'cancelled', finished_at = ? WHERE id = ?", now(), id);
    }
    log.warn('cancellation requested', { job: id, by: user.id, running: !!run, stage: run?.stage });
    this.event(id, 'warn', `Cancellation requested by ${user.username}`);
    this.publish(id);
  }

  retry(user: SessionUser, id: number) {
    const r = this.row(user, id);
    if (!['failed', 'cancelled'].includes(r.status)) throw conflict('Only failed or cancelled jobs can be retried');
    this.ctx.db.run(
      "UPDATE jobs SET status = 'queued', stage = NULL, progress = 0, error = NULL, report = '{}', cancel_requested = 0, started_at = NULL, finished_at = NULL WHERE id = ?",
      id,
    );
    log.info('job retried', { job: id, by: user.id, previous: r.status });
    this.event(id, 'info', `Retried by ${user.username}`);
    audit(this.ctx.db, { id: user.id, username: user.username }, 'job.retry', { type: 'job', id });
    this.publish(id);
    void this.tick();
  }

  delete(user: SessionUser, id: number) {
    const r = this.row(user, id);
    if (!FINAL_STAGES.includes(r.status)) throw conflict('Cancel the job before deleting it');
    if (r.output_path) fs.rmSync(path.dirname(r.output_path), { recursive: true, force: true });
    this.ctx.db.run('DELETE FROM jobs WHERE id = ?', id);
  }

  markDeviceTested(user: SessionUser, id: number, tested: boolean) {
    const r = this.row(user, id);
    if (r.status !== 'completed') throw conflict('Only completed jobs can be marked as tested on a device');
    this.ctx.db.run('UPDATE jobs SET device_tested = ? WHERE id = ?', tested ? 1 : 0, id);
    this.event(id, 'info', tested ? `${user.username} confirmed installation and launch on a device` : `${user.username} removed the device-tested mark`);
    this.publish(id);
  }

  stats() {
    const counts = Object.fromEntries(this.ctx.db.all('SELECT status, COUNT(*) AS n FROM jobs GROUP BY status').map((r) => [r.status, r.n]));
    return { running: this.running.size, counts };
  }

  // ------------------------------------------------------------ scheduling

  private async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const limit = this.ctx.cfg.limits.jobConcurrency;
      const settings = getSettings(this.ctx.db);
      while (this.running.size < limit) {
        const queued = this.ctx.db.all("SELECT id, user_id FROM jobs WHERE status = 'queued' AND cancel_requested = 0 ORDER BY id LIMIT 200");
        const perUser = new Map<number, number>();
        for (const r of this.running.values()) perUser.set(r.userId, (perUser.get(r.userId) ?? 0) + 1);
        const next = queued.find((j) => {
          const u = loadUser(this.ctx.db, j.user_id);
          const max = u?.maxConcurrentJobs ?? settings.defaultMaxConcurrentJobs;
          return (perUser.get(j.user_id) ?? 0) < Math.max(1, max);
        });
        if (!next) {
          if (queued.length) log.info('queued jobs are waiting for a free slot for their owner', { queued: queued.length, running: this.running.size, limit });
          break;
        }
        log.info('dequeued job', { job: next.id, user: next.user_id, queued: queued.length, running: this.running.size, limit });
        await this.launch(next.id);
      }
    } catch (e) {
      log.error('the job scheduler failed; it will retry on the next tick', { err: errInfo(e) });
    } finally {
      this.ticking = false;
    }
  }

  private async launch(id: number) {
    const job = this.ctx.db.get('SELECT * FROM jobs WHERE id = ?', id)!;
    const options = JSON.parse(job.options) as JobOptions;
    this.ctx.db.run("UPDATE jobs SET status = 'preparing', stage = 'Checking credentials', progress = 0.01, started_at = ?, attempts = attempts + 1 WHERE id = ?", now(), id);
    this.publish(id);
    const user = loadUser(this.ctx.db, job.user_id);
    const jl = log.with({ job: id });
    jl.info('launching job', { user: job.user_id, ipa: job.ipa_id, certificate: job.certificate_id, profiles: options.profileIds, attempt: (job.attempts ?? 0) + 1, tweaks: options.tweakIds?.length ?? 0, dropUncoveredExtensions: !!options.dropUncoveredExtensions });
    const failNow = (msg: string, cause?: unknown) => {
      jl.warn('job failed before the worker started', { reason: msg, ...(cause ? { err: errInfo(cause) } : {}) });
      return this.finish(id, 'failed', { error: msg });
    };
    try {
      if (!user) return failNow('The job owner no longer exists or is disabled');
      // Access is re-checked at run time: assignments may have been revoked while the job was queued.
      const cred = this.ctx.credentials;
      if (!cred.canUse(user, 'certificate', job.certificate_id)) return failNow('You no longer have access to the selected certificate');
      for (const pid of options.profileIds) if (!cred.canUse(user, 'profile', pid)) return failNow('You no longer have access to a selected profile');
      const ipa = this.ctx.db.get('SELECT * FROM ipas WHERE id = ?', job.ipa_id);
      if (!ipa) return failNow('The IPA was deleted');

      const rev = await cred.checkRevocation(job.certificate_id);
      jl.info('revocation check', { status: rev.status, detail: rev.detail });
      if (rev.status === 'revoked') return failNow(`The certificate is revoked (${rev.detail})`);
      if (rev.status === 'unknown') {
        if (getSettings(this.ctx.db).blockUnknownRevocation) return failNow(`The certificate's revocation status could not be confirmed (${rev.detail})`);
        this.event(id, 'warn', `Revocation status unknown: ${rev.detail}`);
      } else this.event(id, 'info', 'Certificate is not revoked according to OCSP');
      const pair = cred.checkPair(job.certificate_id, options.profileIds, null);
      if (pair.problems.length) return failNow(pair.problems.join('; '));

      const material = cred.loadSigningMaterial(job.certificate_id);
      if (!material.chainComplete) this.event(id, 'warn', 'The certificate chain is incomplete; the signature contains only the certificates that were found');
      const tweaks = (options.tweakIds ?? []).map((tid) => {
        const t = this.ctx.tweaks.get(user, tid);
        return { id: tid, label: t.kind === 'dylib' ? t.originalName : t.name, kind: t.kind as 'deb' | 'dylib', path: this.ctx.tweaks.filePath(tid) };
      });
      const needsRuntime = tweaks.length > 0 && (options.tweakIds ?? []).some((tid) => this.ctx.tweaks.get(user, tid).analysis.needsHookingRuntime);
      const rt = needsRuntime ? this.ctx.tweaks.defaultRuntime() : null;
      const appName = String(ipa.app_name || ipa.label || 'App').replace(/[^A-Za-z0-9 ._-]/g, '').trim().slice(0, 60) || 'App';
      const outName = `${options.outputName?.replace(/[^A-Za-z0-9 ._-]/g, '').slice(0, 80) || `${appName}${ipa.version ? ` ${ipa.version}` : ''}`} signed.ipa`;
      const outDir = path.join(this.ctx.cfg.paths.signed, String(id));
      const input: PipelineInput = {
        jobId: id,
        ipaPath: path.join(this.ctx.cfg.paths.ipas, ipa.path),
        tempDir: path.join(this.ctx.cfg.paths.temp, `job-${id}`),
        outPath: path.join(outDir, 'signed.ipa'),
        key: {
          certDer: material.key.certDer.toString('base64'),
          keyPem: material.key.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
          chainDer: material.key.chainDer.map((c) => c.toString('base64')),
          subjectCN: material.key.subjectCN,
          teamId: material.key.teamId,
          sha1: material.sha1,
        },
        profiles: options.profileIds.map((pid) => fs.readFileSync(cred.profileFile(pid)).toString('base64')),
        options,
        tweaks,
        runtime: rt ? { label: rt.name, kind: rt.kind, path: path.join(this.ctx.cfg.paths.tweaks, rt.file_path) } : null,
        limits: { maxEntries: this.ctx.cfg.limits.maxArchiveEntries, maxTotalBytes: this.ctx.cfg.limits.maxExtractedMB * 1048576 },
      };
      fs.rmSync(outDir, { recursive: true, force: true });
      jl.info('inputs ready, starting worker', { ipaBytes: ipa.size, profiles: input.profiles.length, tweaks: tweaks.length, runtime: rt?.name ?? null, outName });
      this.spawn(id, user.id, input, outName);
      audit(this.ctx.db, { id: user.id, username: user.username }, 'certificate.use', { type: 'certificate', id: job.certificate_id }, { job: id });
    } catch (e) {
      return failNow((e as Error).message, e);
    }
  }

  private workerUrl(): URL {
    const self = new URL(import.meta.url);
    return new URL(self.pathname.endsWith('.ts') ? './worker.ts' : './worker.js', self);
  }

  private spawn(id: number, userId: number, input: PipelineInput, outName: string) {
    const cancelBuf = new SharedArrayBuffer(4);
    const cancelFlag = new Int32Array(cancelBuf);
    const worker = new Worker(this.workerUrl(), { workerData: { input, cancelFlag: cancelBuf }, resourceLimits: { maxOldGenerationSizeMb: 4096 } });
    const timeoutMs = this.ctx.cfg.limits.jobTimeoutMinutes * 60000;
    const timer = setTimeout(() => {
      log.error('job exceeded its time limit', { job: id, limitMin: this.ctx.cfg.limits.jobTimeoutMinutes, stage: this.running.get(id)?.stage });
      this.safeFinish(id, 'failed', { error: `The job exceeded the ${this.ctx.cfg.limits.jobTimeoutMinutes}-minute time limit` }, true);
    }, timeoutMs);
    const sl = log.with({ job: id });
    const startedAt = Date.now();
    const heartbeat = setInterval(() => {
      const r = this.running.get(id);
      if (r) sl.info('heartbeat: job still running', { stage: r.stage, elapsedMs: Date.now() - r.startedAt, rssMB: Math.round(process.memoryUsage().rss / 1048576), running: this.running.size });
    }, 30_000);
    heartbeat.unref();
    this.running.set(id, { worker, cancelFlag, timer, userId, startedAt, stage: 'preparing', heartbeat });
    sl.info('worker spawned', { thread: worker.threadId, timeoutMin: this.ctx.cfg.limits.jobTimeoutMinutes });
    let lastWrite = 0;
    worker.on('message', (m: { t: string; stage?: string; progress?: number; message?: string; level?: 'info' | 'warn' | 'error'; report?: JobReport | null }) => {
      if (m.t === 'stage') {
        const status = m.stage === 'completed' ? 'packaging' : m.stage;
        const run = this.running.get(id);
        if (run && run.stage !== (m.stage ?? '')) {
          sl.info(`stage ${run.stage} -> ${m.stage}`, { elapsedMs: Date.now() - startedAt, progress: m.progress, detail: m.message });
          run.stage = m.stage ?? run.stage;
        }
        const t = Date.now();
        if (t - lastWrite > 400 || status !== this.ctx.db.get('SELECT status FROM jobs WHERE id = ?', id)?.status) {
          lastWrite = t;
          this.ctx.db.run('UPDATE jobs SET status = ?, stage = ?, progress = ? WHERE id = ?', status ?? 'preparing', m.message ?? null, m.progress ?? 0, id);
          this.publish(id);
        }
      } else if (m.t === 'log') {
        if (m.level === 'warn' || m.level === 'error') sl.warn('job event', { level: m.level, message: m.message });
        this.event(id, m.level ?? 'info', m.message ?? '');
      }
      else if (m.t === 'done') this.safeFinish(id, 'completed', { report: m.report!, outPath: input.outPath, outName });
      else if (m.t === 'cancelled') this.safeFinish(id, 'cancelled', { error: 'Cancelled' });
      else if (m.t === 'error') this.safeFinish(id, 'failed', { error: m.message ?? 'Unknown error', report: m.report ?? undefined });
      else sl.warn('worker sent a message of an unknown type', { type: m.t });
    });
    worker.on('messageerror', (e) => sl.error('a worker message could not be deserialised', { err: errInfo(e) }));
    worker.on('online', () => sl.debug('worker online', { elapsedMs: Date.now() - startedAt }));
    worker.on('error', (e) => {
      sl.error('worker crashed', { elapsedMs: Date.now() - startedAt, stage: this.running.get(id)?.stage, err: errInfo(e) });
      this.safeFinish(id, 'failed', { error: `Worker crashed: ${e.message}` });
    });
    worker.on('exit', (code) => {
      const still = this.running.get(id)?.worker === worker;
      const f = { code, elapsedMs: Date.now() - startedAt, stage: this.running.get(id)?.stage, rssMB: Math.round(process.memoryUsage().rss / 1048576) };
      if (still && this.stopping) sl.info('worker stopped for shutdown', f);
      else if (still) {
        // Exit code 1 with a memory limit of 4 GB usually means the worker ran out of memory (large IPA, many tweaks).
        sl.error('worker exited before reporting a result', { ...f, hint: code === 1 ? 'possible out-of-memory (limit 4096 MB) or a hard crash' : undefined });
        this.safeFinish(id, 'failed', { error: `Worker exited unexpectedly (code ${code})` });
      } else sl.info('worker exited after the job was finished', f);
    });
  }

  /** finish() without a floating promise: a failure while recording the result is logged, not lost. */
  private safeFinish(id: number, status: 'completed' | 'failed' | 'cancelled', r: { error?: string; report?: JobReport; outPath?: string; outName?: string }, terminate = false) {
    this.finish(id, status, r, terminate).catch((e) => log.error('recording the job result failed', { job: id, status, err: errInfo(e) }));
  }

  private async finish(id: number, status: 'completed' | 'failed' | 'cancelled', r: { error?: string; report?: JobReport; outPath?: string; outName?: string }, terminate = false) {
    const run = this.running.get(id);
    if (run) {
      this.running.delete(id);
      clearTimeout(run.timer);
      clearInterval(run.heartbeat);
      if (terminate) {
        log.warn('terminating the worker', { job: id, stage: run.stage, elapsedMs: Date.now() - run.startedAt });
        await run.worker.terminate().catch((e) => log.error('terminating the worker failed', { job: id, err: errInfo(e) }));
      }
      fs.rmSync(path.join(this.ctx.cfg.paths.temp, `job-${id}`), { recursive: true, force: true });
    }
    const job = this.ctx.db.get('SELECT * FROM jobs WHERE id = ?', id);
    if (!job) {
      log.warn('a result arrived for a job that no longer exists', { job: id, status });
      return;
    }
    if (FINAL_STAGES.includes(job.status)) {
      log.warn('a late result was ignored because the job is already final', { job: id, finalStatus: job.status, ignored: status, error: r.error });
      return;
    }
    const jl = log.with({ job: id });
    const elapsedMs = job.started_at ? Date.now() - job.started_at : undefined;
    if (status === 'completed') jl.info('job completed', { elapsedMs, timings: r.report?.timings, outputBytes: r.report?.output?.size, outputSha256: r.report?.output?.sha256, warnings: r.report?.warnings.length ?? 0, verified: r.report?.outcome.verified });
    else if (status === 'cancelled') jl.warn('job cancelled', { elapsedMs });
    else jl.error('job failed', { elapsedMs, error: r.error, timings: r.report?.timings, signed: r.report?.outcome.signed, verified: r.report?.outcome.verified, warnings: r.report?.warnings.length ?? 0 });
    const warnings = [...new Set([...(JSON.parse(job.warnings) as string[]), ...(r.report?.warnings ?? [])])];
    if (status === 'completed' && r.outPath && r.report?.output) {
      this.ctx.db.run(
        `UPDATE jobs SET status = 'completed', stage = NULL, progress = 1, warnings = ?, report = ?, output_path = ?, output_size = ?, output_name = ?, output_sha256 = ?, finished_at = ? WHERE id = ?`,
        JSON.stringify(warnings), JSON.stringify(r.report), r.outPath, r.report.output.size, r.outName ?? 'signed.ipa', r.report.output.sha256, now(), id,
      );
      this.event(id, 'info', 'Completed: signed, verified and packaged');
    } else {
      if (r.outPath) fs.rmSync(path.dirname(r.outPath), { recursive: true, force: true });
      this.ctx.db.run('UPDATE jobs SET status = ?, stage = NULL, error = ?, warnings = ?, report = ?, finished_at = ? WHERE id = ?',
        status, r.error ?? null, JSON.stringify(warnings), JSON.stringify(r.report ?? JSON.parse(job.report)), now(), id);
      this.event(id, status === 'cancelled' ? 'warn' : 'error', r.error ?? status);
    }
    const user = loadUser(this.ctx.db, job.user_id);
    audit(this.ctx.db, user ? { id: user.id, username: user.username } : null, `job.${status}`, { type: 'job', id }, status === 'failed' ? { error: r.error } : undefined);
    if (status !== 'cancelled') {
      const ipa = this.ctx.db.get('SELECT label FROM ipas WHERE id = ?', job.ipa_id);
      void this.ctx.notify.send(job.user_id, {
        kind: `job-${status}`,
        title: status === 'completed' ? `Signed: ${ipa?.label ?? `job ${id}`}` : `Signing failed: ${ipa?.label ?? `job ${id}`}`,
        body: status === 'completed' ? 'Ready to download or install.' : (r.error ?? 'Unknown error').slice(0, 200),
        link: `/jobs/${id}`,
      });
    }
    this.publish(id);
    void this.tick();
  }

  /** Signed outputs older than the retention period (never for active jobs). */
  cleanupOutputs(): number {
    const days = this.ctx.cfg.retention.signedDays;
    if (!days) return 0;
    let n = 0;
    for (const j of this.ctx.db.all("SELECT id, output_path FROM jobs WHERE status = 'completed' AND output_path IS NOT NULL AND finished_at < ?", Date.now() - days * 86400000)) {
      fs.rmSync(path.dirname(j.output_path), { recursive: true, force: true });
      this.ctx.db.run('UPDATE jobs SET output_path = NULL WHERE id = ?', j.id);
      n++;
    }
    const logCutoff = Date.now() - this.ctx.cfg.retention.jobLogDays * 86400000;
    this.ctx.db.run('DELETE FROM job_events WHERE ts < ?', logCutoff);
    return n;
  }
}
