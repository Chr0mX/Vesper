import crypto from 'node:crypto';

/**
 * Diagnostics for the server log (stdout/stderr, which start.bat writes to data/logs/server.log).
 *
 * Everything that reaches the log goes through `redactText`, so a private key, a certificate or profile blob,
 * a session token or an install/UDID link token cannot be printed by accident, whatever the caller passes in.
 * Callers still log only metadata: names, counts, fingerprints, sizes and sanitized URLs.
 *
 * Levels: error and warn go to stderr, info and debug to stdout. debug is off unless VESPER_LOG_LEVEL=debug.
 */
export type Level = 'debug' | 'info' | 'warn' | 'error';
const RANK: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

function threshold(): number {
  const v = String(process.env.VESPER_LOG_LEVEL ?? 'info').toLowerCase() as Level;
  return RANK[v] ?? RANK.info;
}

const PEM = /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(?:-----END [A-Z0-9 ]+-----|$)/g;
// Path tokens that act as passwords: install links, UDID capture links.
const PATH_TOKEN = /(\/(?:install|udid\/(?:profile|receive|result))\/)([A-Za-z0-9_-]{16,})/g;
const BEARER = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const SENSITIVE_PARAM = /([?&;](?:token|access_token|password|passwd|secret|key|auth|authorization|session|sid|code)=)[^&\s"']*/gi;
const BLOB = /[A-Za-z0-9+/_-]{120,}={0,2}/g;
const KEY_VALUE = /\b(keyPem|privateKey|password|passwd|secret|authToken|idmsToken|adsid|dsid)\b(\s*[:=]\s*)(["']?)[^\s,"'}]{4,}\3/gi;

/** Removes anything that looks like a key, certificate, token or large encoded blob from a string. */
export function redactText(s: string): string {
  return s
    .replace(PEM, '[PEM redacted]')
    .replace(PATH_TOKEN, (_m, pre: string, tok: string) => `${pre}${tok.slice(0, 4)}…[${tok.length} chars]`)
    .replace(BEARER, (_m, scheme: string) => `${scheme} [redacted]`)
    .replace(SENSITIVE_PARAM, '$1[redacted]')
    .replace(KEY_VALUE, (_m, k: string, sep: string) => `${k}${sep}[redacted]`)
    .replace(BLOB, (m) => `[${m.length}-char blob]`);
}

/** A URL with token-like path parts and sensitive query values removed. Unparsable input is redacted as text. */
export function safeUrl(url: string | undefined | null): string {
  if (!url) return '-';
  return redactText(url).slice(0, 300);
}

/** Short, one-way identifier for a buffer or string, for correlating without exposing content. */
export function fingerprint(data: Buffer | string | null | undefined): string {
  if (data === null || data === undefined) return '-';
  return crypto.createHash('sha256').update(data).digest('hex').slice(0, 12);
}

export interface ErrInfo {
  name: string;
  message: string;
  code?: string | number;
  stack?: string;
  cause?: ErrInfo;
}

/** The original error with its stack and cause chain, redacted and bounded, for `catch` blocks that used to drop it. */
export function errInfo(e: unknown, depth = 0): ErrInfo {
  if (e instanceof Error) {
    const out: ErrInfo = { name: e.name, message: redactText(e.message).slice(0, 600) };
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string' || typeof code === 'number') out.code = code;
    if (e.stack) out.stack = redactText(e.stack).split('\n').slice(0, 8).join('\n');
    const cause = (e as { cause?: unknown }).cause;
    if (cause !== undefined && depth < 2) out.cause = errInfo(cause, depth + 1);
    return out;
  }
  return { name: typeof e, message: redactText(String(e)).slice(0, 600) };
}

function render(v: unknown): string {
  if (v === undefined) return '-';
  if (v === null) return 'null';
  if (typeof v === 'string') {
    const clean = redactText(v);
    return /^[\w.:/@+-]*$/.test(clean) && clean.length < 80 ? clean : JSON.stringify(clean.slice(0, 400));
  }
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v);
  try {
    return redactText(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? String(x) : x instanceof Date ? x.toISOString() : Buffer.isBuffer(x) ? `[${x.length}-byte buffer]` : x)) ?? '-').slice(0, 1500);
  } catch {
    return '[unserializable]';
  }
}

export type Fields = Record<string, unknown>;

export interface Logger {
  debug(msg: string, f?: Fields): void;
  info(msg: string, f?: Fields): void;
  warn(msg: string, f?: Fields): void;
  error(msg: string, f?: Fields): void;
  /** A logger that adds the same fields (for example job=12) to every line. */
  with(f: Fields): Logger;
}

function emit(level: Level, scope: string, base: Fields, msg: string, f?: Fields) {
  if (RANK[level] < threshold()) return;
  const fields = { ...base, ...f };
  const tail = Object.entries(fields).map(([k, v]) => `${k}=${render(v)}`).join(' ');
  const line = `[vesper] ${level.toUpperCase().padEnd(5)} ${scope}: ${redactText(msg)}${tail ? ` | ${tail}` : ''}`;
  if (level === 'warn' || level === 'error') console.error(line);
  else console.log(line);
}

export function logger(scope: string, base: Fields = {}): Logger {
  return {
    debug: (m, f) => emit('debug', scope, base, m, f),
    info: (m, f) => emit('info', scope, base, m, f),
    warn: (m, f) => emit('warn', scope, base, m, f),
    error: (m, f) => emit('error', scope, base, m, f),
    with: (f) => logger(scope, { ...base, ...f }),
  };
}

/** The request headers worth logging when diagnosing a proxy or an iOS download. Never cookies or authorization. */
export function proxyHeaders(h: Record<string, string | string[] | undefined>): Fields {
  const one = (k: string) => {
    const v = h[k];
    return Array.isArray(v) ? v.join(',') : v;
  };
  return {
    ua: one('user-agent')?.slice(0, 160),
    range: one('range'),
    ifRange: one('if-range') ? 'present' : undefined,
    fwdProto: one('x-forwarded-proto'),
    fwdHost: one('x-forwarded-host'),
    via: one('via'),
    cf: one('cf-ray') ? 'cloudflare' : undefined,
    encoding: one('accept-encoding'),
  };
}
