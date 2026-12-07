import fs from 'node:fs';
import path from 'node:path';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Actor } from '../audit.js';
import { badRequest } from './errors.js';
import { errInfo, logger, safeUrl } from '../diag.js';
import { requestHost, requestIsHttps } from './origin.js';

const flog = logger('http');

export function clientIp(req: FastifyRequest): string {
  return req.ip;
}

export function actorOf(req: FastifyRequest): Actor {
  const u = req.session?.user;
  return { id: u?.id ?? null, username: u?.username ?? null, ip: clientIp(req) };
}

export function body(req: FastifyRequest): Record<string, unknown> {
  const b = req.body;
  if (b === undefined || b === null) return {};
  if (typeof b !== 'object' || Array.isArray(b) || Buffer.isBuffer(b)) throw badRequest('Expected a JSON object');
  return b as Record<string, unknown>;
}

export function query(req: FastifyRequest): Record<string, string | undefined> {
  return (req.query ?? {}) as Record<string, string | undefined>;
}

export function params(req: FastifyRequest): Record<string, string> {
  return (req.params ?? {}) as Record<string, string>;
}

export function numArray(v: unknown, name: string, max = 100): number[] {
  if (!Array.isArray(v)) throw badRequest(`${name} must be a list`);
  if (v.length > max) throw badRequest(`${name} has too many entries`);
  return v.map((x) => {
    const n = Number(x);
    if (!Number.isInteger(n) || n < 1) throw badRequest(`${name} contains an invalid id`);
    return n;
  });
}

export function contentDisposition(name: string, inline = false): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/** Streams a file with Content-Length and single-range support (iOS installers and Safari use ranges). */
export function sendFile(req: FastifyRequest, reply: FastifyReply, file: string, opts: { name?: string; type?: string; inline?: boolean; cache?: string } = {}) {
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch (e) {
    flog.error('file to send cannot be read', { url: safeUrl(req.url), file: path.basename(file), err: errInfo(e) });
    throw e;
  }
  const size = st.size;
  const started = Date.now();
  const base = { method: req.method, url: safeUrl(req.url), file: path.basename(file), size, range: req.headers.range, ua: String(req.headers['user-agent'] ?? '').slice(0, 120), host: requestHost(req), https: requestIsHttps(req) };
  const watch = (status: number, stream: fs.ReadStream, expected: number) => {
    let sent = 0;
    stream.on('data', (c) => (sent += c.length));
    stream.on('error', (e) => flog.error('file stream failed', { ...base, status, sent, expected, ms: Date.now() - started, err: errInfo(e) }));
    // The client closing early (iOS cancels and retries ranges, a proxy times out) is not an error to Node, so look at the byte count.
    reply.raw.on('close', () => {
      if (sent < expected || !reply.raw.writableFinished) flog.warn('client or proxy closed the connection before the file was fully sent', { ...base, status, sent, expected, ms: Date.now() - started });
      else flog.info('file sent', { ...base, status, sent, ms: Date.now() - started });
    });
  };
  reply.header('Accept-Ranges', 'bytes');
  reply.header('Content-Type', opts.type ?? 'application/octet-stream');
  reply.header('Cache-Control', opts.cache ?? 'private, no-store');
  reply.header('Last-Modified', st.mtime.toUTCString());
  if (opts.name) reply.header('Content-Disposition', contentDisposition(opts.name, opts.inline));
  const range = req.headers.range;
  const m = range ? /^bytes=(\d*)-(\d*)$/.exec(range) : null;
  if (m && (m[1] || m[2])) {
    let start = m[1] ? Number(m[1]) : size - Number(m[2]);
    let end = m[1] && m[2] ? Number(m[2]) : size - 1;
    if (start < 0) start = 0;
    if (end >= size) end = size - 1;
    if (start > end || start >= size) {
      flog.warn('unsatisfiable Range request (416)', { ...base, start, end });
      reply.code(416).header('Content-Range', `bytes */${size}`);
      return reply.send();
    }
    reply.code(206).header('Content-Range', `bytes ${start}-${end}/${size}`).header('Content-Length', String(end - start + 1));
    if (req.method === 'HEAD') {
      flog.info('HEAD answered', { ...base, status: 206 });
      return reply.send();
    }
    const rs = fs.createReadStream(file, { start, end });
    watch(206, rs, end - start + 1);
    return reply.send(rs);
  }
  if (range) flog.warn('Range header ignored (not a single bytes=a-b range); sending the whole file with 200', { ...base });
  reply.header('Content-Length', String(size));
  if (req.method === 'HEAD') {
    flog.info('HEAD answered', { ...base, status: 200 });
    return reply.send();
  }
  const rs = fs.createReadStream(file);
  watch(200, rs, size);
  return reply.send(rs);
}

export const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

export function mimeFor(file: string): string {
  return MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
}
