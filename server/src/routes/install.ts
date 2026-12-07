import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AppContext } from '../context.js';
import { HttpError } from '../http/errors.js';
import { params, sendFile } from '../http/util.js';
import { sha256Hex } from '../security/passwords.js';
import { buildXmlPlist } from '../util/plist.js';
import { now } from '../db.js';
import { publicOrigin } from './jobs.js';
import { requestContext, requestHost } from '../http/origin.js';
import { logger, safeUrl } from '../diag.js';

const log = logger('install');

/**
 * Over-the-air installation (spec 9.5). iOS fetches these without cookies, so access is by an
 * unguessable, short-lived token from POST /api/jobs/:id/install. Only the hash is stored.
 */
export function registerInstallRoutes(app: FastifyInstance, ctx: AppContext) {
  const resolve = (req: FastifyRequest) => {
    const token = params(req).token ?? '';
    const deny = (status: number, reason: string, extra: Record<string, unknown> = {}): never => {
      log.warn(`install request refused (${status})`, { reason, method: req.method, url: safeUrl(req.url), tokenLen: token.length, ...extra, ...requestContext(req) });
      throw new HttpError(status, status === 404 ? 'Install link not found' : status === 410 && reason === 'expired' ? 'This install link has expired. Create a new one in Vesper.' : 'The signed app is no longer available', status === 404 ? 'not_found' : reason === 'expired' ? 'expired' : 'gone');
    };
    if (!/^[A-Za-z0-9_-]{40,60}$/.test(token)) return deny(404, 'token has the wrong shape (truncated or altered by a proxy, a chat app or the QR code?)');
    const row = ctx.db.get('SELECT * FROM install_tokens WHERE token_hash = ?', sha256Hex(token));
    if (!row) return deny(404, 'token is unknown (never created, already purged or typed wrongly)');
    if (row.expires_at < Date.now()) return deny(410, 'expired', { job: row.job_id, expiredAgoMs: Date.now() - row.expires_at });
    const out = ctx.jobs.outputFileForToken(row.job_id);
    if (!out) return deny(410, 'the signed output is gone (job deleted, expired by retention or file missing on disk)', { job: row.job_id });
    return { token, row, out };
  };

  const origin = (req: FastifyRequest) => publicOrigin(ctx, req) ?? `https://${requestHost(req) ?? 'localhost'}`;

  app.get('/install/:token/manifest.plist', async (req, reply) => {
    const { token, row, out } = resolve(req);
    const org = origin(req);
    const base = `${org}/install/${token}`;
    const appInfo = out.report.app;
    const ipa = ctx.db.get('SELECT bundle_id, version, app_name, label, icon_path FROM ipas WHERE id = ?', out.ipaId);
    const assets: Record<string, string>[] = [{ kind: 'software-package', url: `${base}/app.ipa` }];
    if (ipa?.icon_path) {
      assets.push({ kind: 'display-image', url: `${base}/icon.png` }, { kind: 'full-size-image', url: `${base}/icon.png` });
    }
    const manifest = {
      items: [
        {
          assets,
          metadata: {
            'bundle-identifier': appInfo?.bundleId ?? ipa?.bundle_id ?? 'unknown',
            'bundle-version': appInfo?.version || ipa?.version || '1.0',
            kind: 'software',
            title: appInfo?.name ?? ipa?.app_name ?? ipa?.label ?? 'App',
          },
        },
      ],
    };
    if (!base.startsWith('https://')) log.error('the manifest points at a non-HTTPS address; iOS will refuse to install from it', { baseUrl: safeUrl(base), job: row.job_id });
    if (!appInfo) log.warn('the job report has no app info; the manifest falls back to library metadata', { job: row.job_id, bundleId: ipa?.bundle_id });
    if (!ipa?.icon_path) log.info('no icon stored for this IPA; the manifest has no image assets', { job: row.job_id });
    const xml = buildXmlPlist(manifest);
    log.info('manifest.plist served', { job: row.job_id, firstFetch: !row.manifest_fetched_at, refetch: !!row.manifest_fetched_at, softwareUrl: safeUrl(assets[0].url), bundleId: manifest.items[0].metadata['bundle-identifier'], version: manifest.items[0].metadata['bundle-version'], bytes: Buffer.byteLength(xml), ...requestContext(req) });
    ctx.db.run('UPDATE install_tokens SET manifest_fetched_at = ? WHERE token_hash = ?', now(), row.token_hash);
    return reply.header('Cache-Control', 'no-store').type('text/xml; charset=utf-8').send(xml);
  });

  const ipaHandler = async (req: FastifyRequest, reply: import('fastify').FastifyReply) => {
    const { row, out } = resolve(req);
    if (!row.manifest_fetched_at) log.warn('the IPA was requested before any manifest.plist fetch on this link; the link was opened by something other than the iOS installer', { job: row.job_id, ...requestContext(req) });
    log.info('IPA download requested', { job: row.job_id, method: req.method, file: out.name, firstFetch: !row.ipa_fetched_at, ...requestContext(req) });
    if (req.method === 'GET') ctx.db.run('UPDATE install_tokens SET ipa_fetched_at = ? WHERE token_hash = ?', now(), row.token_hash);
    return sendFile(req, reply, out.path, { type: 'application/octet-stream', name: out.name });
  };
  app.get('/install/:token/app.ipa', ipaHandler);

  app.get('/install/:token/icon.png', async (req, reply) => {
    const { out } = resolve(req);
    const ipa = ctx.db.get('SELECT icon_path FROM ipas WHERE id = ?', out.ipaId);
    const file = ipa?.icon_path ? path.join(ctx.cfg.paths.ipas, ipa.icon_path) : null;
    if (!file || !fs.existsSync(file)) {
      log.warn('icon requested but missing on disk', { job: out.ipaId, stored: !!ipa?.icon_path, ...requestContext(req) });
      throw new HttpError(404, 'No icon', 'not_found');
    }
    return sendFile(req, reply, file, { type: 'image/png' });
  });
}
