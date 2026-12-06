import fs from 'node:fs';
import path from 'node:path';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Actor } from '../audit.js';
import { badRequest } from './errors.js';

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
  const st = fs.statSync(file);
  const size = st.size;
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
      reply.code(416).header('Content-Range', `bytes */${size}`);
      return reply.send();
    }
    reply.code(206).header('Content-Range', `bytes ${start}-${end}/${size}`).header('Content-Length', String(end - start + 1));
    if (req.method === 'HEAD') return reply.send();
    return reply.send(fs.createReadStream(file, { start, end }));
  }
  reply.header('Content-Length', String(size));
  if (req.method === 'HEAD') return reply.send();
  return reply.send(fs.createReadStream(file));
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
