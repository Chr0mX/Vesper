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
import { requestHost } from '../http/origin.js';

/**
 * Over-the-air installation (spec 9.5). iOS fetches these without cookies, so access is by an
 * unguessable, short-lived token from POST /api/jobs/:id/install. Only the hash is stored.
 */
export function registerInstallRoutes(app: FastifyInstance, ctx: AppContext) {
  const resolve = (req: FastifyRequest) => {
    const token = params(req).token ?? '';
    if (!/^[A-Za-z0-9_-]{40,60}$/.test(token)) throw new HttpError(404, 'Install link not found', 'not_found');
    const row = ctx.db.get('SELECT * FROM install_tokens WHERE token_hash = ?', sha256Hex(token));
    if (!row) throw new HttpError(404, 'Install link not found', 'not_found');
    if (row.expires_at < Date.now()) throw new HttpError(410, 'This install link has expired. Create a new one in Vesper.', 'expired');
    const out = ctx.jobs.outputFileForToken(row.job_id);
    if (!out) throw new HttpError(410, 'The signed app is no longer available', 'gone');
    return { token, row, out };
  };

  const origin = (req: FastifyRequest) => publicOrigin(ctx, req) ?? `https://${requestHost(req) ?? 'localhost'}`;

  app.get('/install/:token/manifest.plist', async (req, reply) => {
    const { token, row, out } = resolve(req);
    const base = `${origin(req)}/install/${token}`;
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
    ctx.db.run('UPDATE install_tokens SET manifest_fetched_at = ? WHERE token_hash = ?', now(), row.token_hash);
    return reply.header('Cache-Control', 'no-store').type('text/xml; charset=utf-8').send(buildXmlPlist(manifest));
  });

  const ipaHandler = async (req: FastifyRequest, reply: import('fastify').FastifyReply) => {
    const { row, out } = resolve(req);
    if (req.method === 'GET') ctx.db.run('UPDATE install_tokens SET ipa_fetched_at = ? WHERE token_hash = ?', now(), row.token_hash);
    return sendFile(req, reply, out.path, { type: 'application/octet-stream', name: out.name });
  };
  app.get('/install/:token/app.ipa', ipaHandler);

  app.get('/install/:token/icon.png', async (req, reply) => {
    const { out } = resolve(req);
    const ipa = ctx.db.get('SELECT icon_path FROM ipas WHERE id = ?', out.ipaId);
    const file = ipa?.icon_path ? path.join(ctx.cfg.paths.ipas, ipa.icon_path) : null;
    if (!file || !fs.existsSync(file)) throw new HttpError(404, 'No icon', 'not_found');
    return sendFile(req, reply, file, { type: 'image/png' });
  });
}
