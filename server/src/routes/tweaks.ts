import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { requirePerm, requireUser } from '../auth.js';
import { audit } from '../audit.js';
import { badRequest, bool, idParam, int, obj, str } from '../http/errors.js';
import { actorOf, body, numArray, params, query } from '../http/util.js';

export function registerTweakRoutes(app: FastifyInstance, ctx: AppContext) {
  app.get('/api/tweaks', async (req) => {
    const user = requireUser(req);
    const def = ctx.tweaks.defaultRuntime();
    return { tweaks: ctx.tweaks.list(user), defaultRuntimeId: def?.id ?? null };
  });

  app.post('/api/tweaks', async (req) => {
    const user = requireUser(req);
    const b = body(req);
    const asRuntime = bool(b.asRuntime, false);
    if (!asRuntime) requirePerm(req, 'tweak.upload');
    const res = await ctx.tweaks.importUpload(user, str(b.uploadId, 'uploadId', { max: 64 }), asRuntime);
    audit(ctx.db, actorOf(req), asRuntime ? 'runtime.upload' : 'tweak.upload', { type: 'tweak', id: res.id }, { name: res.name });
    return res;
  });

  app.get('/api/tweaks/:id', async (req) => ctx.tweaks.get(requireUser(req), idParam(params(req).id)));

  app.delete('/api/tweaks/:id', async (req) => {
    const user = requireUser(req);
    const id = idParam(params(req).id);
    ctx.tweaks.delete(user, id);
    audit(ctx.db, actorOf(req), 'tweak.delete', { type: 'tweak', id });
    return { ok: true };
  });

  app.put('/api/admin/tweaks/default-runtime', async (req) => {
    requirePerm(req, 'admin.tweaks');
    const v = body(req).id;
    const id = v === null ? null : int(v, 'id', { min: 1 });
    if (id !== null) {
      const r = ctx.db.get("SELECT id FROM tweaks WHERE id = ? AND kind = 'runtime'", id);
      if (!r) throw badRequest('Not a hooking runtime');
    }
    ctx.db.setSetting('tweaks.defaultRuntime', id);
    audit(ctx.db, actorOf(req), 'runtime.default', { type: 'tweak', id });
    return { defaultRuntimeId: id };
  });

  /** Compatibility check for the tweak picker, before a job is queued. */
  app.get('/api/tweaks-check', async (req) => {
    const user = requirePerm(req, 'tweak.use');
    const q = query(req);
    const ids = numArray((q.tweakIds ?? '').split(',').filter(Boolean), 'tweakIds', 50);
    const ipa = q.ipaId ? ctx.ipas.get(user, idParam(q.ipaId)) : null;
    return ctx.tweaks.checkSelection(user, ids, ipa ? { archs: ipa.archs, bundleId: q.bundleId || ipa.bundleId || '', encrypted: ipa.encrypted } : null);
  });

  app.get('/api/injection-configs', async (req) => ctx.tweaks.listConfigs(requirePerm(req, 'tweak.use')));

  app.post('/api/injection-configs', async (req) => {
    const user = requirePerm(req, 'tweak.use');
    const b = body(req);
    const id = ctx.tweaks.saveConfig(user, {
      id: b.id === undefined || b.id === null ? undefined : idParam(b.id),
      name: str(b.name, 'Name', { max: 80 }),
      tweakIds: numArray(b.tweakIds ?? [], 'tweakIds', 50),
      options: b.options === undefined ? {} : obj(b.options, 'options'),
    });
    return { id };
  });

  app.delete('/api/injection-configs/:id', async (req) => {
    ctx.tweaks.deleteConfig(requirePerm(req, 'tweak.use'), idParam(params(req).id));
    return { ok: true };
  });
}
