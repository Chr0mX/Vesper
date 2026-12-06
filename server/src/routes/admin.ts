import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { AppContext, RuntimeSettings } from '../context.js';
import { getSettings } from '../context.js';
import { requirePerm } from '../auth.js';
import { audit } from '../audit.js';
import { badRequest, bool, conflict, idParam, int, notFound, obj, str } from '../http/errors.js';
import { actorOf, body, params, query, sendFile } from '../http/util.js';
import { hashPassword, passwordProblems } from '../security/passwords.js';
import { ALL_PERMISSIONS, PERMISSIONS, isPermission } from '../security/permissions.js';
import { now } from '../db.js';
import { USERNAME_RE } from './auth.js';
import { webRoot } from '../app.js';
import { setConfiguredPort, trustedProxyProblems, updateServerConfig } from '../config.js';
import { requestHost, requestIsHttps } from '../http/origin.js';
import { portAvailable } from '../http/listener.js';
import { updateFirewallPort } from '../util/firewall.js';

function temporaryPassword(): string {
  // 16 characters from an unambiguous alphabet, grouped for reading aloud.
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(16);
  const chars = [...bytes].map((b) => alphabet[b % alphabet.length]).join('');
  return `${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}-${chars.slice(12, 16)}`;
}

function nullableInt(v: unknown, name: string, max: number): number | null {
  if (v === null || v === '' || v === undefined) return null;
  return int(v, name, { min: 0, max });
}

export function registerAdminRoutes(app: FastifyInstance, ctx: AppContext) {
  const db = ctx.db;

  const adminCount = (excludeUserId?: number) =>
    db.all('SELECT u.id, r.permissions FROM users u JOIN roles r ON r.id = u.role_id WHERE u.disabled = 0').filter(
      (u) => u.id !== excludeUserId && (JSON.parse(u.permissions) as string[]).includes('admin.users') && (JSON.parse(u.permissions) as string[]).includes('admin.roles'),
    ).length;

  const userView = (u: Record<string, any>) => ({
    id: u.id, username: u.username, roleId: u.role_id, role: u.role_name, disabled: !!u.disabled, mustChangePassword: !!u.must_change_password,
    lockedUntil: u.locked_until && u.locked_until > Date.now() ? u.locked_until : null, storageQuotaMb: u.storage_quota_mb, maxConcurrentJobs: u.max_concurrent_jobs,
    createdAt: u.created_at, lastLoginAt: u.last_login_at, storageBytes: ctx.storage.userUsage(u.id),
  });
  const getUser = (id: number) => {
    const u = db.get('SELECT u.*, r.name AS role_name FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = ?', id);
    if (!u) throw notFound('User');
    return u;
  };

  // ------------------------------------------------------------------ users

  app.get('/api/admin/users', async (req) => {
    const admin = requirePerm(req, 'admin.users', 'admin.assignments');
    const rows = db.all('SELECT u.*, r.name AS role_name FROM users u JOIN roles r ON r.id = u.role_id ORDER BY u.username');
    if (admin.permissions.has('admin.users')) return rows.map(userView);
    // Assignment administrators only need to pick users.
    return rows.map((u) => ({ id: u.id, username: u.username, role: u.role_name, disabled: !!u.disabled }));
  });

  app.post('/api/admin/users', async (req) => {
    requirePerm(req, 'admin.users');
    const b = body(req);
    const username = str(b.username, 'Username', { pattern: USERNAME_RE });
    const roleId = int(b.roleId, 'Role', { min: 1 });
    if (!db.get('SELECT id FROM roles WHERE id = ?', roleId)) throw badRequest('Unknown role');
    if (db.get('SELECT id FROM users WHERE username = ?', username)) throw conflict('This username is taken');
    let password = typeof b.password === 'string' && b.password ? b.password : '';
    const generated = !password;
    if (generated) password = temporaryPassword();
    const problems = passwordProblems(password, username);
    if (problems.length) throw badRequest(problems.join(' '));
    const mustChange = generated || bool(b.mustChangePassword, true);
    const id = db.run(
      'INSERT INTO users (username, password_hash, role_id, must_change_password, storage_quota_mb, max_concurrent_jobs, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      username, await hashPassword(password), roleId, mustChange ? 1 : 0, nullableInt(b.storageQuotaMb, 'Storage quota', 10_000_000), nullableInt(b.maxConcurrentJobs, 'Concurrent jobs', 32), now(), now(),
    ).lastInsertRowid;
    audit(db, actorOf(req), 'user.create', { type: 'user', id }, { username, roleId });
    return { user: userView(getUser(id)), temporaryPassword: generated ? password : null };
  });

  app.patch('/api/admin/users/:id', async (req) => {
    const admin = requirePerm(req, 'admin.users');
    const id = idParam(params(req).id);
    const u = getUser(id);
    const b = body(req);
    const changes: Record<string, unknown> = {};
    if (b.roleId !== undefined) {
      const roleId = int(b.roleId, 'Role', { min: 1 });
      const role = db.get('SELECT * FROM roles WHERE id = ?', roleId);
      if (!role) throw badRequest('Unknown role');
      const perms = JSON.parse(role.permissions) as string[];
      if (!(perms.includes('admin.users') && perms.includes('admin.roles')) && adminCount(id) === 0) throw conflict('This would leave no active administrator');
      db.run('UPDATE users SET role_id = ? WHERE id = ?', roleId, id);
      changes.roleId = roleId;
    }
    if (b.disabled !== undefined) {
      const disabled = bool(b.disabled);
      if (disabled && id === admin.id) throw badRequest('You cannot disable your own account');
      if (disabled && adminCount(id) === 0) throw conflict('This would leave no active administrator');
      db.run('UPDATE users SET disabled = ? WHERE id = ?', disabled ? 1 : 0, id);
      if (disabled) ctx.auth.revokeUserSessions(id);
      changes.disabled = disabled;
    }
    if (b.storageQuotaMb !== undefined) db.run('UPDATE users SET storage_quota_mb = ? WHERE id = ?', (changes.storageQuotaMb = nullableInt(b.storageQuotaMb, 'Storage quota', 10_000_000)), id);
    if (b.maxConcurrentJobs !== undefined) db.run('UPDATE users SET max_concurrent_jobs = ? WHERE id = ?', (changes.maxConcurrentJobs = nullableInt(b.maxConcurrentJobs, 'Concurrent jobs', 32)), id);
    db.run('UPDATE users SET updated_at = ? WHERE id = ?', now(), id);
    audit(db, actorOf(req), 'user.update', { type: 'user', id }, { username: u.username, ...changes });
    return userView(getUser(id));
  });

  app.post('/api/admin/users/:id/reset-password', async (req) => {
    requirePerm(req, 'admin.users');
    const id = idParam(params(req).id);
    const u = getUser(id);
    const password = temporaryPassword();
    db.run('UPDATE users SET password_hash = ?, must_change_password = 1, failed_logins = 0, locked_until = NULL, updated_at = ? WHERE id = ?', await hashPassword(password), now(), id);
    ctx.auth.revokeUserSessions(id);
    audit(db, actorOf(req), 'user.password_reset', { type: 'user', id }, { username: u.username });
    return { temporaryPassword: password };
  });

  app.post('/api/admin/users/:id/unlock', async (req) => {
    requirePerm(req, 'admin.users');
    const id = idParam(params(req).id);
    getUser(id);
    db.run('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = ?', id);
    audit(db, actorOf(req), 'user.unlock', { type: 'user', id });
    return userView(getUser(id));
  });

  app.delete('/api/admin/users/:id', async (req) => {
    const admin = requirePerm(req, 'admin.users');
    const id = idParam(params(req).id);
    const u = getUser(id);
    if (id === admin.id) throw badRequest('You cannot delete your own account');
    if (adminCount(id) === 0) throw conflict('This would leave no active administrator');
    if (db.scalar("SELECT COUNT(*) FROM jobs WHERE user_id = ? AND status NOT IN ('completed','failed','cancelled')", id)) throw conflict('The user has running jobs; cancel them first');
    // Files are removed before the rows, so nothing is left behind on disk.
    const p = ctx.cfg.paths;
    for (const r of db.all('SELECT path, icon_path FROM ipas WHERE owner_id = ?', id)) {
      fs.rmSync(path.join(p.ipas, r.path), { force: true });
      if (r.icon_path) fs.rmSync(path.join(p.ipas, r.icon_path), { force: true });
    }
    for (const r of db.all('SELECT output_path FROM jobs WHERE user_id = ? AND output_path IS NOT NULL', id)) fs.rmSync(path.dirname(r.output_path), { recursive: true, force: true });
    for (const r of db.all("SELECT blob_path FROM certificates WHERE owner_id = ? AND scope = 'personal'", id)) fs.rmSync(path.join(p.certificates, r.blob_path), { force: true });
    for (const r of db.all("SELECT file_path FROM profiles WHERE owner_id = ? AND scope = 'personal'", id)) fs.rmSync(path.join(p.profiles, r.file_path), { force: true });
    for (const r of db.all('SELECT file_path FROM tweaks WHERE owner_id = ?', id)) fs.rmSync(path.join(p.tweaks, r.file_path), { force: true });
    for (const r of db.all('SELECT temp_path FROM uploads WHERE user_id = ?', id)) fs.rmSync(r.temp_path, { force: true });
    db.run('DELETE FROM users WHERE id = ?', id);
    audit(db, actorOf(req), 'user.delete', { type: 'user', id }, { username: u.username });
    return { ok: true };
  });

  // ------------------------------------------------------------------ roles

  app.get('/api/admin/permissions', async (req) => {
    requirePerm(req, 'admin.roles', 'admin.users');
    return Object.entries(PERMISSIONS).map(([key, label]) => ({ key, label }));
  });

  app.get('/api/admin/roles', async (req) => {
    requirePerm(req, 'admin.roles', 'admin.users');
    return db.all('SELECT r.*, (SELECT COUNT(*) FROM users u WHERE u.role_id = r.id) AS users FROM roles r ORDER BY r.builtin DESC, r.name').map((r) => ({
      id: r.id, name: r.name, builtin: !!r.builtin, permissions: JSON.parse(r.permissions), users: r.users,
    }));
  });

  const permsFrom = (v: unknown) => {
    if (!Array.isArray(v)) throw badRequest('permissions must be a list');
    const bad = v.filter((p) => !isPermission(p));
    if (bad.length) throw badRequest(`Unknown permissions: ${bad.join(', ')}`);
    return [...new Set(v as string[])];
  };

  app.post('/api/admin/roles', async (req) => {
    requirePerm(req, 'admin.roles');
    const b = body(req);
    const name = str(b.name, 'Name', { max: 60 });
    if (db.get('SELECT id FROM roles WHERE name = ?', name)) throw conflict('A role with this name exists');
    const perms = permsFrom(b.permissions ?? []);
    const id = db.run('INSERT INTO roles (name, builtin, permissions, created_at) VALUES (?, 0, ?, ?)', name, JSON.stringify(perms), now()).lastInsertRowid;
    audit(db, actorOf(req), 'role.create', { type: 'role', id }, { name, perms });
    return { id, name, builtin: false, permissions: perms, users: 0 };
  });

  app.patch('/api/admin/roles/:id', async (req) => {
    requirePerm(req, 'admin.roles');
    const id = idParam(params(req).id);
    const r = db.get('SELECT * FROM roles WHERE id = ?', id);
    if (!r) throw notFound('Role');
    const b = body(req);
    if (b.name !== undefined) {
      if (r.builtin) throw badRequest('Built-in roles cannot be renamed');
      const name = str(b.name, 'Name', { max: 60 });
      if (db.get('SELECT id FROM roles WHERE name = ? AND id != ?', name, id)) throw conflict('A role with this name exists');
      db.run('UPDATE roles SET name = ? WHERE id = ?', name, id);
    }
    if (b.permissions !== undefined) {
      if (r.name === 'Administrator' && r.builtin) throw badRequest('The Administrator role always has every permission');
      const perms = permsFrom(b.permissions);
      const keepsAdmin = perms.includes('admin.users') && perms.includes('admin.roles');
      if (!keepsAdmin) {
        const others = db.all('SELECT u.id, r.permissions FROM users u JOIN roles r ON r.id = u.role_id WHERE u.disabled = 0 AND u.role_id != ?', id)
          .filter((u) => { const p = JSON.parse(u.permissions) as string[]; return p.includes('admin.users') && p.includes('admin.roles'); });
        if (!others.length) throw conflict('This would leave no active administrator');
      }
      db.run('UPDATE roles SET permissions = ? WHERE id = ?', JSON.stringify(perms), id);
    }
    audit(db, actorOf(req), 'role.update', { type: 'role', id }, b);
    const n = db.get('SELECT * FROM roles WHERE id = ?', id)!;
    return { id: n.id, name: n.name, builtin: !!n.builtin, permissions: JSON.parse(n.permissions), users: db.scalar('SELECT COUNT(*) FROM users WHERE role_id = ?', id) };
  });

  app.delete('/api/admin/roles/:id', async (req) => {
    requirePerm(req, 'admin.roles');
    const id = idParam(params(req).id);
    const r = db.get('SELECT * FROM roles WHERE id = ?', id);
    if (!r) throw notFound('Role');
    if (r.builtin) throw badRequest('Built-in roles cannot be deleted');
    if (db.scalar('SELECT COUNT(*) FROM users WHERE role_id = ?', id)) throw conflict('Users still have this role');
    db.run('DELETE FROM roles WHERE id = ?', id);
    audit(db, actorOf(req), 'role.delete', { type: 'role', id }, { name: r.name });
    return { ok: true };
  });

  // --------------------------------------------------------------- settings

  app.get('/api/admin/settings', async (req) => {
    requirePerm(req, 'admin.settings');
    const c = ctx.cfg;
    return {
      runtime: getSettings(db),
      config: {
        note: 'These values come from the configuration file and need a restart to change.',
        dataDir: c.dataDir, paths: c.paths, server: c.server, tls: { mode: c.tls.mode, extraNames: c.tls.extraNames, certFile: c.tls.certFile }, limits: c.limits, retention: c.retention,
        keyProvider: ctx.keyProviderDescription,
      },
      listeningPort: ctx.server?.port ?? null,
      proxy: {
        publicBaseUrl: c.server.publicBaseUrl,
        trustedProxies: c.server.trustedProxies,
        /** How this very request reached Vesper, so the settings page can show whether the proxy is recognised. */
        seen: {
          origin: requestHost(req) ? `${requestIsHttps(req) ? 'https' : 'http'}://${requestHost(req)}` : null,
          ip: req.ip,
          peer: req.socket.remoteAddress ?? null,
          forwarded: Boolean(req.headers['x-forwarded-for'] || req.headers['x-forwarded-proto'] || req.headers['x-forwarded-host']),
        },
      },
    };
  });

  /** Moves the app to another port now and saves it for the next start. */
  app.put('/api/admin/server/port', async (req) => {
    requirePerm(req, 'admin.settings');
    const port = int(body(req).port, 'Port', { min: 1, max: 65535 });
    const server = ctx.server;
    if (!server) throw conflict('The port can only be changed on a running server.');
    const previous = server.port;
    if (port !== previous) {
      if (!(await portAvailable(ctx.cfg.server.host, port))) {
        throw conflict(`Port ${port} is in use by another program, or needs administrator rights. Choose another port.`);
      }
      await server.move(port);
      setConfiguredPort(port, server.configFile);
      audit(db, actorOf(req), 'server.port', { type: 'settings' }, { from: previous, to: port });
    }
    const firewall = port === previous ? 'unchanged' : await updateFirewallPort(port);
    return { port, previous, firewall };
  });

  /** Reverse proxy settings: applied at once and saved to the configuration file in the data folder. */
  app.put('/api/admin/server/proxy', async (req) => {
    requirePerm(req, 'admin.settings');
    const server = ctx.server;
    if (!server) throw conflict('Proxy settings can only be changed on a running server.');
    const b = body(req);
    const publicBaseUrl = str(b.publicBaseUrl ?? '', 'Public address', { optional: true, max: 200 }).trim().replace(/\/$/, '');
    if (publicBaseUrl && !/^https:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/.test(publicBaseUrl)) throw badRequest('The public address must look like https://sign.example.com (https, no path)');
    if (!Array.isArray(b.trustedProxies) || b.trustedProxies.length > 20 || b.trustedProxies.some((x) => typeof x !== 'string')) throw badRequest('Trusted proxies must be a list of up to 20 addresses');
    const trustedProxies = [...new Set((b.trustedProxies as string[]).map((x) => x.trim()).filter(Boolean))];
    const problems = trustedProxyProblems(trustedProxies);
    if (problems.length) throw badRequest(problems.join('; '));
    const before = { publicBaseUrl: ctx.cfg.server.publicBaseUrl, trustedProxies: ctx.cfg.server.trustedProxies };
    updateServerConfig({ publicBaseUrl, trustedProxies }, server.configFile);
    ctx.cfg.server.publicBaseUrl = publicBaseUrl;
    ctx.cfg.server.trustedProxies = trustedProxies;
    audit(db, actorOf(req), 'server.proxy', { type: 'settings' }, { from: before, to: { publicBaseUrl, trustedProxies } });
    return { publicBaseUrl, trustedProxies };
  });

  app.put('/api/admin/settings', async (req) => {
    requirePerm(req, 'admin.settings');
    const b = obj(body(req).runtime, 'runtime');
    const cur = getSettings(db);
    const n = (v: unknown, name: string, min: number, max: number, fallback: number) => (v === undefined ? fallback : int(v, name, { min, max }));
    const backup = b.backup === undefined ? cur.backup : obj(b.backup, 'backup');
    const anis = b.anisette === undefined ? cur.anisette : obj(b.anisette, 'anisette');
    const mode = anis.mode ?? cur.anisette.mode;
    if (!['auto', 'local', 'remote', 'manual'].includes(String(mode))) throw badRequest('Unknown Anisette mode');
    const listUrl = anis.listUrl === undefined ? cur.anisette.listUrl : str(anis.listUrl, 'Server list address', { optional: true, max: 500 });
    if (listUrl && !/^https?:\/\//.test(listUrl)) throw badRequest('The server list address must start with http:// or https://');
    const destination = backup.destination === undefined ? cur.backup.destination : str(backup.destination, 'Backup destination', { optional: true, max: 500 });
    if (destination && !path.isAbsolute(destination)) throw badRequest('The backup destination must be an absolute path');
    const next: RuntimeSettings = {
      installLinkMinutes: n(b.installLinkMinutes, 'Install link lifetime', 5, 1440, cur.installLinkMinutes),
      defaultMaxConcurrentJobs: n(b.defaultMaxConcurrentJobs, 'Concurrent jobs per user', 1, 32, cur.defaultMaxConcurrentJobs),
      blockUnknownRevocation: b.blockUnknownRevocation === undefined ? cur.blockUnknownRevocation : bool(b.blockUnknownRevocation),
      revocationCheckHours: n(b.revocationCheckHours, 'Revocation check interval', 1, 168, cur.revocationCheckHours),
      expiryWarningDays: n(b.expiryWarningDays, 'Expiry warning', 1, 90, cur.expiryWarningDays),
      defaultStorageQuotaMb: n(b.defaultStorageQuotaMb, 'Default storage quota', 0, 10_000_000, cur.defaultStorageQuotaMb),
      storageWarningPercent: n(b.storageWarningPercent, 'Storage warning', 50, 99, cur.storageWarningPercent),
      backup: {
        enabled: backup.enabled === undefined ? cur.backup.enabled : bool(backup.enabled),
        intervalHours: n(backup.intervalHours, 'Backup interval', 1, 720, cur.backup.intervalHours),
        keep: n(backup.keep, 'Backups to keep', 1, 365, cur.backup.keep),
        includeIpas: backup.includeIpas === undefined ? cur.backup.includeIpas : bool(backup.includeIpas),
        destination,
      },
      anisette: {
        mode: mode as RuntimeSettings['anisette']['mode'],
        manualServerId: anis.manualServerId === undefined ? cur.anisette.manualServerId : anis.manualServerId === null ? null : int(anis.manualServerId, 'Manual server', { min: 1 }),
        listUrl,
        refreshHours: n(anis.refreshHours, 'Server list refresh', 1, 720, cur.anisette.refreshHours),
        failover: anis.failover === undefined ? cur.anisette.failover : bool(anis.failover),
      },
    };
    db.setSetting('runtime', next);
    audit(db, actorOf(req), 'settings.update', { type: 'settings' }, next);
    return { runtime: next };
  });

  // ------------------------------------------------------------------ audit

  app.get('/api/admin/audit', async (req) => {
    requirePerm(req, 'admin.audit');
    const q = query(req);
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (q.action) { where.push("action LIKE ? ESCAPE '\\'"); args.push(`${q.action.slice(0, 100).replace(/[\\%_]/g, (c) => `\\${c}`)}%`); }
    if (q.user) { where.push('username = ?'); args.push(q.user); }
    if (q.from) { where.push('ts >= ?'); args.push(Number(q.from)); }
    if (q.to) { where.push('ts <= ?'); args.push(Number(q.to)); }
    if (q.before) { where.push('id < ?'); args.push(Number(q.before)); }
    const limit = Math.min(Math.max(Number(q.limit) || 100, 1), 500);
    const rows = db.all(`SELECT * FROM audit ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ${limit}`, ...args);
    return rows.map((r) => ({ id: r.id, ts: r.ts, userId: r.user_id, username: r.username, action: r.action, targetType: r.target_type, targetId: r.target_id, details: r.details ? JSON.parse(r.details) : null, ip: r.ip }));
  });

  // ---------------------------------------------------------------- storage

  app.get('/api/admin/storage', async (req) => {
    requirePerm(req, 'admin.storage');
    return ctx.storage.usage(query(req).fresh === '1');
  });

  app.post('/api/admin/storage/cleanup', async (req) => {
    requirePerm(req, 'admin.storage');
    const b = body(req);
    const scope = { temp: bool(b.temp, true), uploads: bool(b.uploads, true), outputs: bool(b.outputs, true) };
    const r = ctx.storage.cleanup(scope);
    audit(db, actorOf(req), 'storage.cleanup', { type: 'storage' }, r);
    return r;
  });

  // ---------------------------------------------------------------- backups

  app.get('/api/admin/backups', async (req) => {
    requirePerm(req, 'admin.backup');
    return { backups: ctx.backup.list(), destination: ctx.backup.destination(), schedule: getSettings(db).backup };
  });

  app.post('/api/admin/backups', async (req) => {
    const user = requirePerm(req, 'admin.backup');
    const b = body(req);
    try {
      const r = await ctx.backup.create(user.id, { includeIpas: bool(b.includeIpas, false), kind: 'manual' });
      audit(db, actorOf(req), 'backup.create', { type: 'backup' }, { includeIpas: bool(b.includeIpas, false) });
      return r;
    } catch (e) {
      if ((e as Error).message.includes('already running')) throw conflict((e as Error).message);
      throw e;
    }
  });

  app.post('/api/admin/backups/:id/verify', async (req) => {
    requirePerm(req, 'admin.backup');
    const id = idParam(params(req).id);
    const b = body(req);
    const r = await ctx.backup.verify(id, typeof b.recoveryKey === 'string' && b.recoveryKey ? b.recoveryKey : undefined);
    audit(db, actorOf(req), 'backup.verify', { type: 'backup', id }, { ok: r.ok });
    return r;
  });

  app.get('/api/admin/backups/:id/download', async (req, reply) => {
    requirePerm(req, 'admin.backup');
    const id = idParam(params(req).id);
    const b = db.get('SELECT * FROM backups WHERE id = ?', id);
    if (!b || !fs.existsSync(b.path)) throw notFound('Backup file');
    audit(db, actorOf(req), 'backup.download', { type: 'backup', id });
    return sendFile(req, reply, b.path, { name: path.basename(b.path) });
  });

  app.delete('/api/admin/backups/:id', async (req) => {
    requirePerm(req, 'admin.backup');
    const id = idParam(params(req).id);
    ctx.backup.delete(id);
    audit(db, actorOf(req), 'backup.delete', { type: 'backup', id });
    return { ok: true };
  });

  // ------------------------------------------------------------ diagnostics

  app.get('/api/admin/diagnostics', async (req) => {
    requirePerm(req, 'admin.diagnostics');
    const dbFile = path.join(ctx.cfg.paths.database, 'vesper.sqlite');
    const mem = process.memoryUsage();
    return {
      version: ctx.version,
      node: process.version,
      platform: `${os.type()} ${os.release()} (${process.arch})`,
      hostname: os.hostname(),
      cpus: os.cpus().length,
      memory: { rss: mem.rss, heapUsed: mem.heapUsed, systemFree: os.freemem(), systemTotal: os.totalmem() },
      uptimeSeconds: Math.round((Date.now() - ctx.startedAt) / 1000),
      database: { file: dbFile, size: fs.existsSync(dbFile) ? fs.statSync(dbFile).size : null, integrity: (db.get('PRAGMA quick_check') as Record<string, string>)?.quick_check ?? null },
      keyProvider: ctx.keyProviderDescription,
      tls: ctx.tls.getStatus(),
      webApp: { root: webRoot(), built: fs.existsSync(path.join(webRoot(), 'index.html')) },
      jobs: ctx.jobs.stats(),
      anisette: ctx.anisette.status(),
      apple: ctx.apple.summary(),
      push: { enabled: !!ctx.notify.publicKey, subscriptions: db.scalar('SELECT COUNT(*) FROM push_subscriptions') },
      counts: {
        users: db.scalar('SELECT COUNT(*) FROM users'),
        ipas: db.scalar('SELECT COUNT(*) FROM ipas'),
        certificates: db.scalar('SELECT COUNT(*) FROM certificates'),
        profiles: db.scalar('SELECT COUNT(*) FROM profiles'),
        tweaks: db.scalar('SELECT COUNT(*) FROM tweaks'),
      },
      permissions: ALL_PERMISSIONS.length,
    };
  });

}
