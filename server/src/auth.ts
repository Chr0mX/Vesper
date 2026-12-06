import '@fastify/cookie';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Db, Row } from './db.js';
import type { VesperConfig } from './config.js';
import { dummyPasswordHash, randomToken, sha256Hex, verifyPassword } from './security/passwords.js';
import { forbidden, tooMany, unauthorized } from './http/errors.js';
import { isPermission, type Permission } from './security/permissions.js';

export const SESSION_COOKIE = 'vesper_sid';
export const CSRF_HEADER = 'x-vesper-csrf';

export interface SessionUser {
  id: number;
  username: string;
  roleId: number;
  roleName: string;
  permissions: Set<Permission>;
  mustChangePassword: boolean;
  maxConcurrentJobs: number | null;
  storageQuotaMb: number | null;
}

export interface SessionInfo {
  id: string; // hash of the token
  csrfToken: string;
  user: SessionUser;
}

declare module 'fastify' {
  interface FastifyRequest {
    session: SessionInfo | null;
  }
}

export function loadUser(db: Db, userId: number): SessionUser | null {
  const row = db.get<Row>(
    'SELECT u.*, r.name AS role_name, r.permissions FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = ?',
    userId,
  );
  if (!row || row.disabled) return null;
  const perms = new Set<Permission>((JSON.parse(row.permissions) as unknown[]).filter(isPermission));
  return {
    id: row.id,
    username: row.username,
    roleId: row.role_id,
    roleName: row.role_name,
    permissions: perms,
    mustChangePassword: !!row.must_change_password,
    maxConcurrentJobs: row.max_concurrent_jobs ?? null,
    storageQuotaMb: row.storage_quota_mb ?? null,
  };
}

export class AuthService {
  constructor(private db: Db, private cfg: VesperConfig) {}

  private attemptKey(ip: string) {
    return `ip:${ip}`;
  }

  /** Returns the session token on success. Locks accounts and throttles IPs after repeated failures. */
  async login(username: string, password: string, ip: string, userAgent: string): Promise<{ token: string; session: SessionInfo }> {
    const now = Date.now();
    const { loginMaxFailures, loginLockMinutes } = this.cfg.security;
    const windowMs = loginLockMinutes * 60_000;

    const ipRow = this.db.get<Row>('SELECT * FROM login_attempts WHERE key = ?', this.attemptKey(ip));
    if (ipRow && now - ipRow.window_start < windowMs && ipRow.failures >= loginMaxFailures * 4) {
      throw tooMany('Too many failed sign-in attempts from this address. Try again later.');
    }

    const user = this.db.get<Row>('SELECT * FROM users WHERE username = ?', username);
    const ok = await verifyPassword(password, user?.password_hash ?? (await dummyPasswordHash()));

    if (user?.locked_until && user.locked_until > now) {
      throw tooMany('This account is temporarily locked after failed sign-in attempts.');
    }
    if (!user || !ok || user.disabled) {
      this.recordFailure(ip, now, windowMs);
      if (user && !user.disabled) {
        const failures = user.failed_logins + 1;
        const lock = failures >= loginMaxFailures ? now + windowMs : null;
        this.db.run('UPDATE users SET failed_logins = ?, locked_until = ? WHERE id = ?', lock ? 0 : failures, lock, user.id);
      }
      throw unauthorized('Incorrect username or password');
    }

    this.db.run('UPDATE users SET failed_logins = 0, locked_until = NULL, last_login_at = ? WHERE id = ?', now, user.id);
    this.db.run('DELETE FROM login_attempts WHERE key = ?', this.attemptKey(ip));
    return this.createSession(user.id, ip, userAgent);
  }

  private recordFailure(ip: string, now: number, windowMs: number) {
    const key = this.attemptKey(ip);
    const row = this.db.get<Row>('SELECT * FROM login_attempts WHERE key = ?', key);
    if (!row || now - row.window_start >= windowMs) {
      this.db.run('INSERT INTO login_attempts (key, failures, window_start) VALUES (?, 1, ?) ON CONFLICT(key) DO UPDATE SET failures = 1, window_start = excluded.window_start', key, now);
    } else {
      this.db.run('UPDATE login_attempts SET failures = failures + 1 WHERE key = ?', key);
    }
  }

  createSession(userId: number, ip: string, userAgent: string): { token: string; session: SessionInfo } {
    const token = randomToken(32);
    const id = sha256Hex(token);
    const csrf = randomToken(24);
    const now = Date.now();
    const expires = now + this.cfg.security.sessionMaxDays * 86_400_000;
    this.db.run(
      'INSERT INTO sessions (id, user_id, csrf_token, created_at, last_seen_at, expires_at, user_agent, ip) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      id, userId, csrf, now, now, expires, userAgent.slice(0, 300), ip,
    );
    const user = loadUser(this.db, userId)!;
    return { token, session: { id, csrfToken: csrf, user } };
  }

  resolve(token: string | undefined): SessionInfo | null {
    if (!token || token.length > 100) return null;
    const id = sha256Hex(token);
    const row = this.db.get<Row>('SELECT * FROM sessions WHERE id = ?', id);
    if (!row) return null;
    const now = Date.now();
    const idleMs = this.cfg.security.sessionIdleDays * 86_400_000;
    if (row.expires_at < now || now - row.last_seen_at > idleMs) {
      this.db.run('DELETE FROM sessions WHERE id = ?', id);
      return null;
    }
    const user = loadUser(this.db, row.user_id);
    if (!user) {
      this.db.run('DELETE FROM sessions WHERE id = ?', id);
      return null;
    }
    if (now - row.last_seen_at > 60_000) this.db.run('UPDATE sessions SET last_seen_at = ? WHERE id = ?', now, id);
    return { id, csrfToken: row.csrf_token, user };
  }

  logout(sessionId: string) {
    this.db.run('DELETE FROM sessions WHERE id = ?', sessionId);
  }

  revokeUserSessions(userId: number, exceptSessionId?: string) {
    if (exceptSessionId) this.db.run('DELETE FROM sessions WHERE user_id = ? AND id != ?', userId, exceptSessionId);
    else this.db.run('DELETE FROM sessions WHERE user_id = ?', userId);
  }

  purgeExpired() {
    const now = Date.now();
    this.db.run('DELETE FROM sessions WHERE expires_at < ? OR last_seen_at < ?', now, now - this.cfg.security.sessionIdleDays * 86_400_000);
    this.db.run('DELETE FROM login_attempts WHERE window_start < ?', now - this.cfg.security.loginLockMinutes * 60_000);
  }
}

export function requireUser(req: FastifyRequest): SessionUser {
  if (!req.session) throw unauthorized();
  return req.session.user;
}

export function requirePerm(req: FastifyRequest, ...perms: Permission[]): SessionUser {
  const user = requireUser(req);
  if (!perms.some((p) => user.permissions.has(p))) throw forbidden();
  return user;
}

export function hasPerm(user: SessionUser, p: Permission): boolean {
  return user.permissions.has(p);
}

export function setSessionCookie(reply: FastifyReply, token: string, secure: boolean, maxDays: number) {
  reply.setCookie(SESSION_COOKIE, token, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure,
    maxAge: maxDays * 86400,
  });
}

export function clearSessionCookie(reply: FastifyReply) {
  reply.clearCookie(SESSION_COOKIE, { path: '/' });
}
