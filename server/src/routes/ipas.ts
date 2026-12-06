import fs from 'node:fs';
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { requirePerm, requireUser } from '../auth.js';
import { audit } from '../audit.js';
import { bool, idParam, notFound, str } from '../http/errors.js';
import { actorOf, body, params, query, sendFile } from '../http/util.js';

export function registerIpaRoutes(app: FastifyInstance, ctx: AppContext) {
  app.get('/api/ipas', async (req) => {
    const user = requireUser(req);
    const q = query(req);
    return ctx.ipas.list(user, { search: q.search?.slice(0, 100), sort: q.sort, encrypted: q.encrypted === undefined ? undefined : q.encrypted === '1' });
  });

  app.get('/api/admin/ipas', async (req) => ctx.ipas.adminAll(requireUser(req)));

  app.post('/api/ipas', async (req) => {
    const user = requirePerm(req, 'ipa.upload');
    const b = body(req);
    const res = await ctx.ipas.importUpload(user, str(b.uploadId, 'uploadId', { max: 64 }), { label: str(b.label, 'Label', { optional: true, max: 120 }) || undefined, allowDuplicate: bool(b.allowDuplicate, false) });
    audit(ctx.db, actorOf(req), 'ipa.upload', { type: 'ipa', id: res.ipa.id }, { bundleId: res.ipa.bundleId, size: res.ipa.size, encrypted: res.ipa.encrypted });
    return res;
  });

  app.get('/api/ipas/:id', async (req) => ctx.ipas.get(requireUser(req), idParam(params(req).id)));

  app.get('/api/ipas/:id/history', async (req) => ctx.ipas.history(requireUser(req), idParam(params(req).id)));

  app.get('/api/ipas/:id/icon', async (req, reply) => {
    const p = ctx.ipas.iconPath(requireUser(req), idParam(params(req).id));
    if (!p || !fs.existsSync(p)) throw notFound('Icon');
    return sendFile(req, reply, p, { type: 'image/png', cache: 'private, max-age=86400' });
  });

  app.get('/api/ipas/:id/download', async (req, reply) => {
    const user = requireUser(req);
    const f = ctx.ipas.filePath(user, idParam(params(req).id));
    return sendFile(req, reply, f.path, { name: f.name, type: 'application/octet-stream' });
  });

  app.patch('/api/ipas/:id', async (req) => {
    const user = requireUser(req);
    const id = idParam(params(req).id);
    ctx.ipas.rename(user, id, str(body(req).label, 'Label', { max: 120 }));
    return ctx.ipas.get(user, id);
  });

  app.delete('/api/ipas/:id', async (req) => {
    const user = requireUser(req);
    const id = idParam(params(req).id);
    const r = ctx.ipas.delete(user, id);
    audit(ctx.db, actorOf(req), 'ipa.delete', { type: 'ipa', id }, { label: r.label });
    return { ok: true };
  });
}
