import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AppContext } from '../context.js';
import { getSettings } from '../context.js';
import { hasPerm, requireUser, SESSION_COOKIE } from '../auth.js';
import { audit } from '../audit.js';
import { badRequest, bool, conflict, idParam, int, obj, str } from '../http/errors.js';
import { actorOf, body, numArray, params, query, sendFile } from '../http/util.js';
import { requestHost, requestIsHttps } from '../http/origin.js';
import { randomToken, sha256Hex } from '../security/passwords.js';
import type { JobOptions } from '../jobs/pipeline.js';
import type { CustomizeOptions } from '../ipa/customize.js';
import { now } from '../db.js';
import { logger, safeUrl } from '../diag.js';
import { requestContext } from '../http/origin.js';

const olog = logger('ota');

const HASH_MODES = ['auto', 'sha256', 'dual'];

function parseCustomize(v: unknown): CustomizeOptions | undefined {
  if (v === undefined || v === null) return undefined;
  const c = obj(v, 'customize');
  const out: CustomizeOptions = {};
  const s = (k: keyof CustomizeOptions, max = 200) => {
    if (c[k] !== undefined && c[k] !== null && c[k] !== '') (out as Record<string, unknown>)[k] = str(c[k], k, { max });
  };
  s('displayName', 100);
  s('bundleId', 155);
  s('version', 40);
  s('build', 40);
  for (const k of ['updateNestedIds', 'removeUrlSchemes', 'fileSharing', 'removeSupportedDevices', 'removeWatchApps', 'confirmRemovals'] as const) {
    if (c[k] !== undefined) out[k] = bool(c[k]);
  }
  if (c.removeExtensions !== undefined) {
    if (!Array.isArray(c.removeExtensions) || c.removeExtensions.length > 100) throw badRequest('removeExtensions must be a list');
    out.removeExtensions = c.removeExtensions.map((x) => str(x, 'extension path', { max: 300 }));
  }
  if (c.plistSet !== undefined) {
    const ps = obj(c.plistSet, 'plistSet');
    const set: Record<string, string | number | boolean> = {};
    for (const [k, val] of Object.entries(ps).slice(0, 100)) {
      if (!['string', 'number', 'boolean'].includes(typeof val)) throw badRequest(`plistSet.${k} must be text, a number or true/false`);
      set[k.slice(0, 200)] = val as string | number | boolean;
    }
    out.plistSet = set;
  }
  if (c.plistDelete !== undefined) {
    if (!Array.isArray(c.plistDelete) || c.plistDelete.length > 100) throw badRequest('plistDelete must be a list');
    out.plistDelete = c.plistDelete.map((x) => str(x, 'plist key', { max: 200 }));
  }
  return Object.keys(out).length ? out : undefined;
}

function parseOptions(v: unknown): Omit<JobOptions, 'profileIds'> {
  const o = v === undefined ? {} : obj(v, 'options');
  const out: Omit<JobOptions, 'profileIds'> = {};
  out.customize = parseCustomize(o.customize);
  if (o.tweakIds !== undefined) out.tweakIds = numArray(o.tweakIds, 'tweakIds', 50);
  if (o.injectWeak !== undefined) out.injectWeak = bool(o.injectWeak);
  if (o.resolveWildcardAppId !== undefined) out.resolveWildcardAppId = bool(o.resolveWildcardAppId);
  if (o.dropUncoveredExtensions !== undefined) out.dropUncoveredExtensions = bool(o.dropUncoveredExtensions);
  if (o.removeEntitlements !== undefined) {
    if (!Array.isArray(o.removeEntitlements) || o.removeEntitlements.length > 100) throw badRequest('removeEntitlements must be a list');
    out.removeEntitlements = o.removeEntitlements.map((x) => str(x, 'entitlement', { max: 200 }));
  }
  if (o.hashMode !== undefined) {
    if (!HASH_MODES.includes(String(o.hashMode))) throw badRequest('Unknown hash mode');
    out.hashMode = o.hashMode as JobOptions['hashMode'];
  }
  if (o.deviceUdid) out.deviceUdid = str(o.deviceUdid, 'deviceUdid', { max: 40 });
  if (o.outputName) {
    const n = str(o.outputName, 'outputName', { max: 120 });
    if (/[\\/:*?"<>|\x00-\x1f]/.test(n)) throw badRequest('The output name contains characters that are not allowed in file names');
    out.outputName = n;
  }
  return out;
}

/**
 * Origin for links that devices open. It is the HTTPS address the request arrived on (the public
 * name from X-Forwarded-Host behind a trusted proxy, the LAN address or name on direct access), so
 * both ways in produce links that work. The configured public URL is the fallback when the request
 * is not HTTPS or carries no usable host. Over-the-air installation needs HTTPS, hence null otherwise.
 */
export function publicOrigin(ctx: AppContext, req: FastifyRequest): string | null {
  const host = requestHost(req);
  const https = requestIsHttps(req);
  if (host && https) return `https://${host}`;
  const configured = ctx.cfg.server.publicBaseUrl;
  // Falling back means the request did not look like HTTPS to the server: usually a proxy that terminates TLS
  // without sending X-Forwarded-Proto, or a proxy address missing from server.trustedProxies.
  olog.warn('public origin: the request does not look like HTTPS on a valid host', { host, https, usingPublicBaseUrl: !!configured, publicBaseUrl: safeUrl(configured), ...requestContext(req) });
  if (configured) return configured.replace(/\/$/, '');
  return null;
}

export function registerJobRoutes(app: FastifyInstance, ctx: AppContext) {
  app.post('/api/jobs', async (req) => {
    const user = requireUser(req);
    const b = body(req);
    return ctx.jobs.create(user, {
      ipaIds: numArray(b.ipaIds, 'ipaIds', 50),
      certificateId: int(b.certificateId, 'certificateId', { min: 1 }),
      profileIds: numArray(b.profileIds, 'profileIds', 20),
      options: parseOptions(b.options),
      iconUploadId: b.iconUploadId ? str(b.iconUploadId, 'iconUploadId', { max: 64 }) : undefined,
    });
  });

  app.get('/api/jobs', async (req) => {
    const user = requireUser(req);
    const q = query(req);
    return ctx.jobs.list(user, { status: q.status?.slice(0, 20), all: q.all === '1', limit: q.limit ? Number(q.limit) : undefined, batchId: q.batchId?.slice(0, 64) });
  });

  app.get('/api/jobs/:id', async (req) => ctx.jobs.get(requireUser(req), idParam(params(req).id)));

  app.post('/api/jobs/:id/cancel', async (req) => {
    const user = requireUser(req);
    const id = idParam(params(req).id);
    ctx.jobs.cancel(user, id);
    audit(ctx.db, actorOf(req), 'job.cancel', { type: 'job', id });
    return ctx.jobs.get(user, id);
  });

  app.post('/api/jobs/:id/retry', async (req) => {
    const user = requireUser(req);
    const id = idParam(params(req).id);
    ctx.jobs.retry(user, id);
    return ctx.jobs.get(user, id);
  });

  app.delete('/api/jobs/:id', async (req) => {
    const user = requireUser(req);
    const id = idParam(params(req).id);
    ctx.jobs.delete(user, id);
    audit(ctx.db, actorOf(req), 'job.delete', { type: 'job', id });
    return { ok: true };
  });

  app.post('/api/jobs/:id/device-tested', async (req) => {
    const user = requireUser(req);
    const id = idParam(params(req).id);
    ctx.jobs.markDeviceTested(user, id, bool(body(req).tested, true));
    return ctx.jobs.get(user, id);
  });

  app.get('/api/jobs/:id/download', async (req, reply) => {
    const user = requireUser(req);
    const id = idParam(params(req).id);
    const f = ctx.jobs.outputFile(user, id);
    audit(ctx.db, actorOf(req), 'job.download', { type: 'job', id });
    return sendFile(req, reply, f.path, { name: f.name, type: 'application/octet-stream' });
  });

  app.post('/api/jobs/:id/install', async (req) => {
    const user = requireUser(req);
    const id = idParam(params(req).id);
    ctx.jobs.outputFile(user, id);
    const origin = publicOrigin(ctx, req);
    if (!origin) {
      olog.error('install link refused: no HTTPS origin and no publicBaseUrl configured', { job: id, ...requestContext(req) });
      throw conflict('Installing on a device needs HTTPS with a certificate the device trusts. Turn on HTTPS (local CA or certificate files) in the server configuration.');
    }
    const token = randomToken(32);
    const minutes = getSettings(ctx.db).installLinkMinutes;
    const expiresAt = now() + minutes * 60_000;
    ctx.db.run('INSERT INTO install_tokens (token_hash, job_id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)', sha256Hex(token), id, user.id, now(), expiresAt);
    audit(ctx.db, actorOf(req), 'job.install_link', { type: 'job', id }, { minutes });
    const manifestUrl = `${origin}/install/${token}/manifest.plist`;
    olog.info('install link created', { job: id, user: user.id, minutes, origin, manifestUrl: safeUrl(manifestUrl), itmsUrl: safeUrl(`itms-services://?action=download-manifest&url=${encodeURIComponent(manifestUrl)}`), originSource: origin.startsWith('https://') && requestHost(req) && origin === `https://${requestHost(req)}` ? 'request host' : 'publicBaseUrl', ...requestContext(req) });
    return { itmsUrl: `itms-services://?action=download-manifest&url=${encodeURIComponent(manifestUrl)}`, manifestUrl, expiresAt };
  });

  // What the phone has fetched through the newest install link: tells a blocked manifest from a blocked download.
  app.get('/api/jobs/:id/install-status', async (req) => {
    const user = requireUser(req);
    const id = idParam(params(req).id);
    ctx.jobs.outputFile(user, id);
    const row = ctx.db.get('SELECT created_at, expires_at, manifest_fetched_at, ipa_fetched_at FROM install_tokens WHERE job_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT 1', id, user.id);
    return row ? { createdAt: row.created_at, expiresAt: row.expires_at, manifestFetchedAt: row.manifest_fetched_at ?? null, ipaFetchedAt: row.ipa_fetched_at ?? null } : null;
  });

  app.get('/api/dashboard', async (req) => {
    const user = requireUser(req);
    const db = ctx.db;
    const certs = ctx.credentials.listCertificates(user);
    const profiles = ctx.credentials.listProfiles(user);
    const warnDays = getSettings(db).expiryWarningDays;
    const soon = Date.now() + warnDays * 86_400_000;
    const counts = Object.fromEntries(db.all('SELECT status, COUNT(*) AS n FROM jobs WHERE user_id = ? GROUP BY status', user.id).map((r) => [r.status, r.n]));
    const active = db.scalar("SELECT COUNT(*) FROM jobs WHERE user_id = ? AND status NOT IN ('queued','completed','failed','cancelled')", user.id);
    return {
      ipas: db.scalar('SELECT COUNT(*) FROM ipas WHERE owner_id = ?', user.id),
      signed: counts.completed ?? 0,
      activeJobs: active,
      queuedJobs: counts.queued ?? 0,
      failedJobs: counts.failed ?? 0,
      certificates: certs.length,
      usableCertificates: certs.filter((c) => (c.notAfter ?? 0) > Date.now() && c.revocation.status !== 'revoked').length,
      expiringCertificates: certs.filter((c) => c.notAfter && c.notAfter > Date.now() && c.notAfter < soon).map((c) => ({ id: c.id, name: c.name, notAfter: c.notAfter })),
      expiringProfiles: profiles.filter((p) => p.expires && p.expires > Date.now() && p.expires < soon).map((p) => ({ id: p.id, name: p.name, expires: p.expires })),
      storage: { bytes: ctx.storage.userUsage(user.id), quotaBytes: ctx.storage.quotaBytes(user) },
      anisette: hasPerm(user, 'appleid.use') || hasPerm(user, 'admin.anisette') ? { mode: getSettings(db).anisette.mode, healthy: ctx.anisette.status().healthy } : null,
      recentJobs: ctx.jobs.list(user, { limit: 8 }),
      admin: hasPerm(user, 'admin.jobs') ? { running: ctx.jobs.stats().running, queued: db.scalar("SELECT COUNT(*) FROM jobs WHERE status = 'queued'"), users: db.scalar('SELECT COUNT(*) FROM users'), storageWarnings: ctx.storage.usage().warnings } : null,
    };
  });

  /** Server-sent events: job updates and notification counts, so the PWA reflects state without polling. */
  app.get('/api/events', (req, reply) => {
    const user = requireUser(req);
    const all = query(req).all === '1' && hasPerm(user, 'admin.jobs');
    const cookie = req.cookies[SESSION_COOKIE];
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 3000\n\n');
    const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    send('hello', { unread: ctx.notify.unreadCount(user.id) });
    const onJob = (j: { userId: number }) => {
      if (all || j.userId === user.id) send('job', j);
    };
    const onNote = (userId: number) => {
      if (userId === user.id) send('notification', { unread: ctx.notify.unreadCount(user.id) });
    };
    ctx.jobs.on('job', onJob);
    ctx.notify.events.on('notification', onNote);
    const ping = setInterval(() => {
      if (!ctx.auth.resolve(cookie)) {
        send('signed-out', {});
        res.end();
        return;
      }
      res.write(': ping\n\n');
    }, 25_000);
    const cleanup = () => {
      clearInterval(ping);
      ctx.jobs.off('job', onJob);
      ctx.notify.events.off('notification', onNote);
    };
    req.raw.on('close', cleanup);
    res.on('error', cleanup);
  });
}
