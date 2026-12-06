import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { clearSessionCookie, requireUser, setSessionCookie } from '../auth.js';
import { audit } from '../audit.js';
import { badRequest, conflict, notFound, str } from '../http/errors.js';
import { actorOf, body, clientIp, params } from '../http/util.js';
import { requestIsHttps } from '../http/origin.js';
import { hashPassword, passwordProblems, verifyPassword } from '../security/passwords.js';
import { now } from '../db.js';

export const USERNAME_RE = /^[A-Za-z0-9._-]{3,40}$/;
const RECOVERY_PURPOSE = 'pending-recovery-key';

export function meView(ctx: AppContext, s: NonNullable<import('fastify').FastifyRequest['session']>) {
  const u = s.user;
  return {
    user: {
      id: u.id,
      username: u.username,
      role: u.roleName,
      permissions: [...u.permissions],
      mustChangePassword: u.mustChangePassword,
      storageQuotaMb: u.storageQuotaMb,
      maxConcurrentJobs: u.maxConcurrentJobs,
    },
    csrfToken: s.csrfToken,
    unreadNotifications: ctx.notify.unreadCount(u.id),
  };
}

/** Kept encrypted until the first administrator has seen it once (spec 19.3.1). */
export function storePendingRecoveryKey(ctx: AppContext, key: string) {
  ctx.db.setSetting('setup.recoveryKey', ctx.vault.encryptJson(key, RECOVERY_PURPOSE));
}

export function registerAuthRoutes(app: FastifyInstance, ctx: AppContext, secure: boolean) {
  const userCount = () => ctx.db.scalar('SELECT COUNT(*) FROM users');

  app.get('/api/health', async () => ({ ok: true, version: ctx.version }));

  app.get('/api/setup', async () => ({
    needsSetup: userCount() === 0,
    recoveryKeyPending: !!ctx.db.getSetting<string | null>('setup.recoveryKey', null),
    tls: ctx.tls.getStatus(),
  }));

  app.post('/api/setup', async (req, reply) => {
    if (userCount() > 0) throw conflict('Setup has already been completed');
    const b = body(req);
    const username = str(b.username, 'Username', { pattern: USERNAME_RE });
    const password = typeof b.password === 'string' ? b.password : '';
    const problems = passwordProblems(password, username);
    if (problems.length) throw badRequest(problems.join(' '));
    const hash = await hashPassword(password);
    const role = ctx.db.get("SELECT id FROM roles WHERE name = 'Administrator'");
    if (!role) throw new Error('Administrator role missing');
    const userId = ctx.db.tx(() => {
      if (ctx.db.scalar('SELECT COUNT(*) FROM users') > 0) throw conflict('Setup has already been completed');
      // Setup signs the administrator in, so it counts as their first sign-in.
      return ctx.db.run('INSERT INTO users (username, password_hash, role_id, created_at, updated_at, last_login_at) VALUES (?, ?, ?, ?, ?, ?)', username, hash, role.id, now(), now(), now()).lastInsertRowid;
    });
    const enc = ctx.db.getSetting<string | null>('setup.recoveryKey', null);
    let recoveryKey: string | null = null;
    if (enc) {
      recoveryKey = ctx.vault.decryptJson<string>(enc, RECOVERY_PURPOSE);
      ctx.db.run("DELETE FROM settings WHERE key = 'setup.recoveryKey'");
    }
    audit(ctx.db, { id: userId, username, ip: clientIp(req) }, 'setup.complete', { type: 'user', id: userId });
    const { token, session } = ctx.auth.createSession(userId, clientIp(req), String(req.headers['user-agent'] ?? ''));
    setSessionCookie(reply, token, secure || requestIsHttps(req), ctx.cfg.security.sessionMaxDays);
    return { ...meView(ctx, session), recoveryKey };
  });

  app.post('/api/auth/login', async (req, reply) => {
    const b = body(req);
    const username = str(b.username, 'Username', { max: 100 });
    const password = typeof b.password === 'string' ? b.password : '';
    try {
      const { token, session } = await ctx.auth.login(username, password, clientIp(req), String(req.headers['user-agent'] ?? ''));
      setSessionCookie(reply, token, secure || requestIsHttps(req), ctx.cfg.security.sessionMaxDays);
      audit(ctx.db, { id: session.user.id, username: session.user.username, ip: clientIp(req) }, 'auth.login');
      return meView(ctx, session);
    } catch (e) {
      audit(ctx.db, { id: null, username, ip: clientIp(req) }, 'auth.login_failed', undefined, { reason: (e as Error).message });
      throw e;
    }
  });

  app.post('/api/auth/logout', async (req, reply) => {
    if (req.session) {
      ctx.auth.logout(req.session.id);
      audit(ctx.db, actorOf(req), 'auth.logout');
    }
    clearSessionCookie(reply);
    return { ok: true };
  });

  app.get('/api/auth/me', async (req) => {
    requireUser(req);
    return meView(ctx, req.session!);
  });

  app.post('/api/auth/password', async (req) => {
    const user = requireUser(req);
    const b = body(req);
    const current = typeof b.currentPassword === 'string' ? b.currentPassword : '';
    const next = typeof b.newPassword === 'string' ? b.newPassword : '';
    const row = ctx.db.get('SELECT password_hash FROM users WHERE id = ?', user.id)!;
    if (!(await verifyPassword(current, row.password_hash))) throw badRequest('The current password is incorrect');
    if (current === next) throw badRequest('Choose a password different from the current one');
    const problems = passwordProblems(next, user.username);
    if (problems.length) throw badRequest(problems.join(' '));
    ctx.db.run('UPDATE users SET password_hash = ?, must_change_password = 0, updated_at = ? WHERE id = ?', await hashPassword(next), now(), user.id);
    ctx.auth.revokeUserSessions(user.id, req.session!.id);
    audit(ctx.db, actorOf(req), 'auth.password_changed', { type: 'user', id: user.id });
    return { ok: true };
  });

  app.get('/api/auth/sessions', async (req) => {
    const user = requireUser(req);
    return ctx.db.all('SELECT id, created_at, last_seen_at, expires_at, user_agent, ip FROM sessions WHERE user_id = ? ORDER BY last_seen_at DESC', user.id).map((s) => ({
      id: s.id.slice(0, 16), current: s.id === req.session!.id, createdAt: s.created_at, lastSeenAt: s.last_seen_at, expiresAt: s.expires_at, userAgent: s.user_agent, ip: s.ip,
    }));
  });

  app.delete('/api/auth/sessions/:id', async (req) => {
    const user = requireUser(req);
    const prefix = params(req).id;
    if (!/^[0-9a-f]{16}$/.test(prefix)) throw badRequest('Invalid session id');
    const row = ctx.db.get("SELECT id FROM sessions WHERE user_id = ? AND substr(id, 1, 16) = ?", user.id, prefix);
    if (!row) throw notFound('Session');
    ctx.auth.logout(row.id);
    audit(ctx.db, actorOf(req), 'auth.session_revoked');
    return { ok: true };
  });
}
