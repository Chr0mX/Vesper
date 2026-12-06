import type { Db } from './db.js';

export interface Actor {
  id: number | null;
  username: string | null;
  ip?: string | null;
}

const SECRET_KEYS = /pass(word)?|secret|token|private|key|cookie|session|adi_pb|otp|code/i;

/** Removes anything that looks like a secret before it reaches the audit table. */
export function scrub(value: unknown, depth = 0): unknown {
  if (depth > 5) return '[depth]';
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => scrub(v, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = SECRET_KEYS.test(k) ? '[redacted]' : scrub(v, depth + 1);
    return out;
  }
  if (typeof value === 'string' && value.length > 500) return `${value.slice(0, 500)}…`;
  return value;
}

export function audit(db: Db, actor: Actor | null, action: string, target?: { type: string; id?: string | number | null }, details?: unknown): void {
  db.run(
    'INSERT INTO audit (ts, user_id, username, action, target_type, target_id, details, ip) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    Date.now(),
    actor?.id ?? null,
    actor?.username ?? null,
    action,
    target?.type ?? null,
    target?.id != null ? String(target.id) : null,
    details === undefined ? null : JSON.stringify(scrub(details)),
    actor?.ip ?? null,
  );
}
