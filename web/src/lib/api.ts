/** JSON client for the Vesper API: same-origin cookies, CSRF header, and errors with the server's message. */

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly details: unknown = null,
  ) {
    super(message);
  }
}

let csrfToken = '';
export function setCsrfToken(t: string) {
  csrfToken = t;
}

type Listener = () => void;
const signedOutListeners = new Set<Listener>();
/** Called when the server says the session is gone (401 on an API call). */
export function onSignedOut(fn: Listener) {
  signedOutListeners.add(fn);
  return () => {
    signedOutListeners.delete(fn);
  };
}

const NETWORK_MESSAGE = "Can't reach the Vesper server. Check the connection and try again.";

async function parseError(res: Response): Promise<ApiError> {
  let body: { error?: string; code?: string; details?: unknown } | null = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  // An answer without Vesper's JSON error body came from somewhere else: a proxy in front of Vesper
  // (timeout, Vesper restarting or unreachable) or a crash. Say so, with the status, instead of guessing.
  const message = body?.error ?? (res.status >= 500 ? `The server ran into an error (HTTP ${res.status}). The answer did not come from Vesper itself: check data/logs/server.log, and the reverse proxy if you use one.` : `Request failed (${res.status})`);
  return new ApiError(message, res.status, body?.code ?? `http_${res.status}`, body?.details ?? null);
}

export interface RequestOptions {
  signal?: AbortSignal;
  /** Do not report a 401 as a lost session (used by the sign-in screens). */
  quiet401?: boolean;
}

export async function api<T>(method: string, path: string, body?: unknown, opts: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (method !== 'GET' && method !== 'HEAD' && csrfToken) headers['x-vesper-csrf'] = csrfToken;
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'same-origin',
      cache: 'no-store',
      signal: opts.signal,
    });
  } catch (e) {
    if ((e as Error).name === 'AbortError') throw e;
    throw new ApiError(NETWORK_MESSAGE, 0, 'network');
  }
  if (!res.ok) {
    const err = await parseError(res);
    if (res.status === 401 && !opts.quiet401) for (const fn of signedOutListeners) fn();
    throw err;
  }
  if (res.status === 204) return undefined as T;
  const type = res.headers.get('content-type') ?? '';
  return (type.includes('application/json') ? await res.json() : await res.text()) as T;
}

export const get = <T>(path: string, opts?: RequestOptions) => api<T>('GET', path, undefined, opts);
export const post = <T>(path: string, body: unknown = {}, opts?: RequestOptions) => api<T>('POST', path, body, opts);
export const put = <T>(path: string, body: unknown = {}, opts?: RequestOptions) => api<T>('PUT', path, body, opts);
export const patch = <T>(path: string, body: unknown = {}, opts?: RequestOptions) => api<T>('PATCH', path, body, opts);
export const del = <T>(path: string, opts?: RequestOptions) => api<T>('DELETE', path, undefined, opts);

/** Sends raw bytes (upload chunks). */
export async function putBytes<T>(path: string, data: Blob, signal?: AbortSignal): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream', 'x-vesper-csrf': csrfToken, Accept: 'application/json' },
      body: data,
      credentials: 'same-origin',
      cache: 'no-store',
      signal,
    });
  } catch (e) {
    if ((e as Error).name === 'AbortError') throw e;
    throw new ApiError(NETWORK_MESSAGE, 0, 'network');
  }
  if (!res.ok) {
    const err = await parseError(res);
    if (res.status === 401) for (const fn of signedOutListeners) fn();
    throw err;
  }
  return (await res.json()) as T;
}

export function errorMessage(e: unknown): string {
  if (e instanceof ApiError) return e.message;
  if (e instanceof Error) return e.message;
  return String(e);
}

/** Query string from an object, skipping empty values. */
export function qs(params: Record<string, string | number | boolean | null | undefined>): string {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '' || v === false) continue;
    u.set(k, v === true ? '1' : String(v));
  }
  const s = u.toString();
  return s ? `?${s}` : '';
}
