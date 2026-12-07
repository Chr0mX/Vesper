import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { requirePerm } from '../auth.js';
import { audit } from '../audit.js';
import { bool, idParam, int, str } from '../http/errors.js';
import { actorOf, body, clientIp, params, query } from '../http/util.js';

export function registerAppleRoutes(app: FastifyInstance, ctx: AppContext) {
  const apple = ctx.apple;
  const acct = (req: import('fastify').FastifyRequest) => ({ user: requirePerm(req, 'appleid.use'), id: idParam(params(req).id) });

  app.get('/api/apple/accounts', async (req) => apple.list(requirePerm(req, 'appleid.use')));

  app.post('/api/apple/login', async (req) => {
    const user = requirePerm(req, 'appleid.use');
    const b = body(req);
    return apple.startLogin(user, str(b.appleId, 'Apple ID', { max: 200 }), typeof b.password === 'string' ? b.password : '', bool(b.remember, false), clientIp(req));
  });

  app.post('/api/apple/login/:loginId/code', async (req) => {
    const user = requirePerm(req, 'appleid.use');
    return apple.submitCode(user, str(params(req).loginId, 'loginId', { max: 64 }), str(body(req).code, 'Code', { max: 12 }), clientIp(req));
  });

  app.post('/api/apple/login/:loginId/resend', async (req) => {
    const user = requirePerm(req, 'appleid.use');
    const b = body(req);
    return apple.resendCode(user, str(params(req).loginId, 'loginId', { max: 64 }), b.phoneId === undefined || b.phoneId === null ? undefined : int(b.phoneId, 'phoneId', { min: 0 }));
  });

  app.post('/api/apple/accounts/:id/sign-out', async (req) => {
    const { user, id } = acct(req);
    apple.signOut(user, id);
    if (bool(body(req).forgetDevice, false)) {
      ctx.anisette.resetIdentity(user.id);
      audit(ctx.db, actorOf(req), 'anisette.identity_reset', { type: 'user', id: user.id });
    }
    return { ok: true };
  });

  app.delete('/api/apple/accounts/:id', async (req) => {
    const { user, id } = acct(req);
    apple.remove(user, id);
    if (query(req).forgetDevice === '1') {
      ctx.anisette.resetIdentity(user.id);
      audit(ctx.db, actorOf(req), 'anisette.identity_reset', { type: 'user', id: user.id });
    }
    return { ok: true };
  });

  app.get('/api/apple/accounts/:id/teams', async (req) => {
    const { user, id } = acct(req);
    return apple.teams(user, id);
  });

  app.put('/api/apple/accounts/:id/team', async (req) => {
    const { user, id } = acct(req);
    return apple.selectTeam(user, id, str(body(req).teamId, 'teamId', { max: 20 }));
  });

  app.get('/api/apple/accounts/:id/devices', async (req) => {
    const { user, id } = acct(req);
    return apple.devices(user, id);
  });

  app.post('/api/apple/accounts/:id/devices', async (req) => {
    const { user, id } = acct(req);
    const b = body(req);
    return apple.registerDevice(user, id, str(b.name, 'Device name', { optional: true, max: 50 }), str(b.udid, 'UDID', { max: 40 }));
  });

  app.delete('/api/apple/accounts/:id/devices/:deviceId', async (req) => {
    const { user, id } = acct(req);
    return apple.removeDevice(user, id, str(params(req).deviceId, 'deviceId', { max: 40, pattern: /^[A-Za-z0-9]+$/ }));
  });

  app.get('/api/apple/accounts/:id/app-ids', async (req) => {
    const { user, id } = acct(req);
    return apple.appIds(user, id);
  });

  app.get('/api/apple/accounts/:id/certificates', async (req) => {
    const { user, id } = acct(req);
    return apple.certificates(user, id);
  });

  app.delete('/api/apple/accounts/:id/certificates/:certId', async (req) => {
    const { user, id } = acct(req);
    return apple.revokeCertificate(user, id, str(params(req).certId, 'certId', { max: 40, pattern: /^[A-Za-z0-9]+$/ }));
  });

  app.post('/api/apple/accounts/:id/provision', async (req) => {
    const { user, id } = acct(req);
    const b = body(req);
    return apple.provision(user, id, {
      bundleId: str(b.bundleId, 'Bundle ID', { max: 155 }),
      appName: str(b.appName, 'App name', { max: 100 }),
      udid: b.udid ? str(b.udid, 'UDID', { max: 40 }) : undefined,
      deviceName: b.deviceName ? str(b.deviceName, 'Device name', { max: 50 }) : undefined,
      revokeExisting: bool(b.revokeExisting, false),
      distribution: b.distribution === 'adhoc' ? 'adhoc' : 'development',
      ...(b.ipaId
        ? (() => {
            const insp = ctx.ipas.get(user, int(b.ipaId, 'ipaId', { min: 1 })).inspection;
            const ent = insp.mainSignature.entitlements as Record<string, unknown> | null;
            const groups = ent && Array.isArray(ent['com.apple.security.application-groups']) ? (ent['com.apple.security.application-groups'] as unknown[]).filter((g): g is string => typeof g === 'string') : [];
            return { extensionIds: insp.extensions.map((e) => e.bundleId).slice(0, 20), appGroups: groups };
          })()
        : {}),
    });
  });

  // Each user's own Anisette identity.
  app.get('/api/apple/anisette', async (req) => {
    const user = requirePerm(req, 'appleid.use');
    const s = ctx.anisette.status();
    return {
      identity: ctx.anisette.identityInfo(user.id),
      mode: s.mode,
      local: s.local,
      selectedServer: s.selectedServer ? { name: s.selectedServer.name, health: s.selectedServer.health, lastSuccessAt: s.selectedServer.lastSuccessAt } : null,
      healthyServers: s.healthy,
      lastError: s.lastError?.message ?? null,
    };
  });

  app.delete('/api/apple/anisette/identity', async (req) => {
    const user = requirePerm(req, 'appleid.use');
    ctx.anisette.resetIdentity(user.id);
    audit(ctx.db, actorOf(req), 'anisette.identity_reset', { type: 'user', id: user.id });
    return { ok: true };
  });

  // Administration of Anisette servers.
  app.get('/api/admin/anisette', async (req) => {
    requirePerm(req, 'admin.anisette');
    return { ...ctx.anisette.status(), events: ctx.anisette.events(Number(query(req).limit) || 100) };
  });

  app.post('/api/admin/anisette/servers', async (req) => {
    requirePerm(req, 'admin.anisette');
    const b = body(req);
    const s = ctx.anisette.addServer(str(b.name, 'Name', { optional: true, max: 80 }), str(b.url, 'Address', { max: 300 }));
    audit(ctx.db, actorOf(req), 'anisette.server_add', { type: 'anisette_server', id: s.id }, { url: s.url });
    return ctx.anisette.checkServer(s.id);
  });

  app.patch('/api/admin/anisette/servers/:id', async (req) => {
    requirePerm(req, 'admin.anisette');
    const id = idParam(params(req).id);
    const b = body(req);
    const s = ctx.anisette.updateServer(id, { name: b.name === undefined ? undefined : str(b.name, 'Name', { max: 80 }), enabled: b.enabled === undefined ? undefined : bool(b.enabled) });
    audit(ctx.db, actorOf(req), 'anisette.server_update', { type: 'anisette_server', id }, b);
    return s;
  });

  app.delete('/api/admin/anisette/servers/:id', async (req) => {
    requirePerm(req, 'admin.anisette');
    const id = idParam(params(req).id);
    ctx.anisette.deleteServer(id);
    audit(ctx.db, actorOf(req), 'anisette.server_delete', { type: 'anisette_server', id });
    return { ok: true };
  });

  app.post('/api/admin/anisette/servers/:id/check', async (req) => {
    requirePerm(req, 'admin.anisette');
    return ctx.anisette.checkServer(idParam(params(req).id));
  });

  app.post('/api/admin/anisette/check-all', async (req) => {
    requirePerm(req, 'admin.anisette');
    return ctx.anisette.checkAll();
  });

  app.post('/api/admin/anisette/sync', async (req) => {
    requirePerm(req, 'admin.anisette');
    const r = await ctx.anisette.syncList();
    audit(ctx.db, actorOf(req), 'anisette.sync', { type: 'anisette' }, r);
    return r;
  });
}
