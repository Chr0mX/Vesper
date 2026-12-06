export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code = 'error',
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export const badRequest = (msg: string, details?: unknown) => new HttpError(400, msg, 'bad_request', details);
export const unauthorized = (msg = 'Sign in required') => new HttpError(401, msg, 'unauthorized');
export const forbidden = (msg = 'You do not have permission for this action') => new HttpError(403, msg, 'forbidden');
export const notFound = (what = 'Resource') => new HttpError(404, `${what} not found`, 'not_found');
export const conflict = (msg: string, details?: unknown) => new HttpError(409, msg, 'conflict', details);
export const tooMany = (msg: string) => new HttpError(429, msg, 'rate_limited');

/** Small runtime validators for request bodies; keeps input checking explicit at each route. */
export function str(v: unknown, name: string, opts: { min?: number; max?: number; optional?: boolean; pattern?: RegExp } = {}): string {
  if (v === undefined || v === null || v === '') {
    if (opts.optional) return '';
    throw badRequest(`${name} is required`);
  }
  if (typeof v !== 'string') throw badRequest(`${name} must be text`);
  const t = v.trim();
  if (opts.min !== undefined && t.length < opts.min) throw badRequest(`${name} must be at least ${opts.min} characters`);
  if (t.length > (opts.max ?? 1000)) throw badRequest(`${name} is too long`);
  if (opts.pattern && !opts.pattern.test(t)) throw badRequest(`${name} has an invalid format`);
  return t;
}

export function int(v: unknown, name: string, opts: { min?: number; max?: number; optional?: boolean } = {}): number {
  if (v === undefined || v === null || v === '') {
    if (opts.optional) return NaN;
    throw badRequest(`${name} is required`);
  }
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isInteger(n)) throw badRequest(`${name} must be a whole number`);
  if (opts.min !== undefined && n < opts.min) throw badRequest(`${name} must be at least ${opts.min}`);
  if (opts.max !== undefined && n > opts.max) throw badRequest(`${name} must be at most ${opts.max}`);
  return n;
}

export function bool(v: unknown, fallback = false): boolean {
  if (v === undefined || v === null) return fallback;
  if (typeof v === 'boolean') return v;
  if (v === 'true' || v === '1' || v === 1) return true;
  if (v === 'false' || v === '0' || v === 0) return false;
  throw badRequest('Expected true or false');
}

export function obj(v: unknown, name: string): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw badRequest(`${name} must be an object`);
  return v as Record<string, unknown>;
}

export function idParam(v: unknown): number {
  return int(v, 'id', { min: 1 });
}
