import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { APPLE_CA_PEMS } from '../signing/apple-ca.js';

/**
 * Small HTTP client for Apple and Anisette servers.
 * TLS verification is always on. gsa.apple.com chains to the Apple Root CA, which is not in every
 * system store, so the Apple roots are added to Node's bundled roots instead of disabling checks.
 */
const APPLE_ROOTS = APPLE_CA_PEMS.filter((c) => c.name === 'AppleRootCACert' || c.name === 'AppleRootCACertG3').map((c) => c.pem);
const agent = new https.Agent({ ca: [...tls.rootCertificates, ...APPLE_ROOTS], keepAlive: true, maxSockets: 16 });

export class NetError extends Error {
  constructor(message: string, readonly kind: 'timeout' | 'network' | 'http' | 'invalid', readonly status?: number) {
    super(message);
  }
}

export interface HttpResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

export function request(
  url: string,
  opts: { method?: string; headers?: Record<string, string>; body?: Buffer | string; timeoutMs?: number; maxBytes?: number } = {},
): Promise<HttpResult> {
  const u = new URL(url);
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return Promise.reject(new NetError(`Unsupported URL scheme ${u.protocol}`, 'invalid'));
  const mod = u.protocol === 'https:' ? https : http;
  const body = opts.body === undefined ? undefined : Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(opts.body, 'utf8');
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (body) headers['Content-Length'] = String(body.length);
  const timeoutMs = opts.timeoutMs ?? 20000;
  const maxBytes = opts.maxBytes ?? 8 << 20;
  return new Promise((resolve, reject) => {
    const req = mod.request(
      u,
      { method: opts.method ?? 'GET', headers, agent: u.protocol === 'https:' ? agent : undefined, timeout: timeoutMs },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > maxBytes) {
            req.destroy(new NetError(`Response from ${u.host} is larger than ${maxBytes} bytes`, 'invalid'));
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on('error', (e) => reject(new NetError(`${u.host}: ${e.message}`, 'network')));
      },
    );
    req.on('timeout', () => req.destroy(new NetError(`${u.host} did not answer within ${Math.round(timeoutMs / 1000)} s`, 'timeout')));
    req.on('error', (e) => reject(e instanceof NetError ? e : new NetError(`${u.host}: ${e.message}`, 'network')));
    if (body) req.write(body);
    req.end();
  });
}

export async function requestJson<T = unknown>(url: string, opts: Parameters<typeof request>[1] = {}): Promise<{ status: number; data: T }> {
  const r = await request(url, { ...opts, headers: { Accept: 'application/json', ...(opts.headers ?? {}) } });
  if (r.status === 503) throw new NetError(`${new URL(url).host} answered HTTP 503 (service unavailable)`, 'http', 503);
  let data: T;
  try {
    data = JSON.parse(r.body.toString('utf8')) as T;
  } catch {
    throw new NetError(`${new URL(url).host} answered HTTP ${r.status} with a body that is not JSON`, r.status >= 400 ? 'http' : 'invalid', r.status);
  }
  return { status: r.status, data };
}

export { agent as appleTlsAgent };
