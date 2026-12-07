import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AppContext } from '../context.js';
import { now, type Row } from '../db.js';
import { badRequest, conflict, forbidden, notFound } from '../http/errors.js';
import type { SessionUser } from '../auth.js';

export const UPLOAD_KINDS = {
  ipa: { exts: ['.ipa', '.tipa'], maxMB: 0 },
  deb: { exts: ['.deb'], maxMB: 512 },
  dylib: { exts: ['.dylib'], maxMB: 256 },
  runtime: { exts: ['.deb', '.dylib'], maxMB: 512 },
  p12: { exts: ['.p12', '.pfx'], maxMB: 1 },
  profile: { exts: ['.mobileprovision'], maxMB: 2 },
  icon: { exts: ['.png'], maxMB: 10 },
  credbundle: { exts: ['.zip'], maxMB: 20 },
} as const;
export type UploadKind = keyof typeof UPLOAD_KINDS;

export function isUploadKind(k: unknown): k is UploadKind {
  return typeof k === 'string' && k in UPLOAD_KINDS;
}

function view(r: Row) {
  return { id: r.id, kind: r.kind, filename: r.filename, size: r.size, received: r.received, status: r.status, createdAt: r.created_at, updatedAt: r.updated_at };
}

/** Chunked, resumable uploads: the client sends chunks at the offset the server confirmed last. */
export class UploadService {
  constructor(private ctx: AppContext) {}

  get chunkSize() {
    return this.ctx.cfg.limits.chunkSizeMB * 1048576;
  }

  maxBytes(kind: UploadKind) {
    const mb = UPLOAD_KINDS[kind].maxMB || this.ctx.cfg.limits.maxUploadMB;
    return mb * 1048576;
  }

  create(user: SessionUser, kind: UploadKind, filename: string, size: number) {
    const spec = UPLOAD_KINDS[kind];
    const base = path.basename(filename.replace(/\\/g, '/')).slice(0, 200);
    if (!spec.exts.some((e) => base.toLowerCase().endsWith(e))) throw badRequest(`Expected a ${spec.exts.join(' or ')} file`);
    if (!Number.isSafeInteger(size) || size <= 0) throw badRequest('Invalid file size');
    if (size > this.maxBytes(kind)) throw badRequest(`The file is larger than the ${Math.round(this.maxBytes(kind) / 1048576)} MB limit`);
    this.ctx.storage.assertQuota(user, size);
    const id = crypto.randomUUID();
    const temp = path.join(this.ctx.cfg.paths.uploads, `${id}.part`);
    fs.writeFileSync(temp, Buffer.alloc(0), { mode: 0o600 });
    this.ctx.db.run('INSERT INTO uploads (id, user_id, kind, filename, size, received, temp_path, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?)',
      id, user.id, kind, base, size, temp, 'receiving', now(), now());
    return { ...this.get(user, id), chunkSize: this.chunkSize };
  }

  private row(user: SessionUser, id: string): Row {
    const r = this.ctx.db.get('SELECT * FROM uploads WHERE id = ?', id);
    if (!r) throw notFound('Upload');
    if (r.user_id !== user.id) throw forbidden();
    return r;
  }

  get(user: SessionUser, id: string) {
    return view(this.row(user, id));
  }

  listActive(user: SessionUser) {
    return this.ctx.db.all("SELECT * FROM uploads WHERE user_id = ? AND status = 'receiving' ORDER BY created_at DESC", user.id).map(view);
  }

  append(user: SessionUser, id: string, offset: number, chunk: Buffer) {
    const r = this.row(user, id);
    if (r.status !== 'receiving') throw conflict('The upload is not accepting data', { received: r.received });
    if (offset !== r.received) throw conflict('Offset does not match the received size', { received: r.received });
    if (chunk.length === 0) throw badRequest('Empty chunk');
    if (chunk.length > this.chunkSize) throw badRequest('Chunk is larger than the chunk size');
    if (r.received + chunk.length > r.size) throw badRequest('Chunk runs past the declared file size');
    // The file may be longer than "received" if a previous request died mid-write; truncate first.
    const fd = fs.openSync(r.temp_path, 'r+');
    try {
      fs.ftruncateSync(fd, r.received);
      fs.writeSync(fd, chunk, 0, chunk.length, r.received);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    const received = r.received + chunk.length;
    this.ctx.db.run('UPDATE uploads SET received = ?, updated_at = ? WHERE id = ?', received, now(), id);
    return { received, size: r.size, complete: received === r.size };
  }

  /** Hands the completed file to a consumer. The consumer must move or delete the returned path. */
  take(user: SessionUser, id: string, kinds: UploadKind[]): { path: string; filename: string; size: number; kind: UploadKind } {
    const r = this.row(user, id);
    if (!kinds.includes(r.kind)) throw badRequest(`This upload is a ${r.kind}, expected ${kinds.join(' or ')}`);
    if (r.status !== 'receiving' || r.received !== r.size) throw conflict('The upload is not complete', { received: r.received, size: r.size });
    if (fs.statSync(r.temp_path).size !== r.size) throw conflict('The uploaded file size does not match; please upload again');
    this.ctx.db.run("UPDATE uploads SET status = 'consumed', updated_at = ? WHERE id = ?", now(), id);
    return { path: r.temp_path, filename: r.filename, size: r.size, kind: r.kind };
  }

  /** Reads a small completed upload into memory and removes it. */
  takeBuffer(user: SessionUser, id: string, kinds: UploadKind[]): { data: Buffer; filename: string } {
    const t = this.take(user, id, kinds);
    try {
      return { data: fs.readFileSync(t.path), filename: t.filename };
    } finally {
      fs.rmSync(t.path, { force: true });
    }
  }

  cancel(user: SessionUser, id: string) {
    const r = this.row(user, id);
    fs.rmSync(r.temp_path, { force: true });
    this.ctx.db.run('DELETE FROM uploads WHERE id = ?', id);
  }

  /** Removes incomplete uploads older than the retention setting and consumed rows. */
  cleanup(): number {
    const cutoff = Date.now() - this.ctx.cfg.retention.incompleteUploadHours * 3600000;
    let n = 0;
    for (const r of this.ctx.db.all("SELECT * FROM uploads WHERE (status = 'receiving' AND updated_at < ?) OR (status = 'consumed' AND updated_at < ?)", cutoff, Date.now() - 3600000)) {
      fs.rmSync(r.temp_path, { force: true });
      this.ctx.db.run('DELETE FROM uploads WHERE id = ?', r.id);
      n++;
    }
    return n;
  }
}

export function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}
