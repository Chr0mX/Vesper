import fs from 'node:fs';
import path from 'node:path';
import type { AppContext } from '../context.js';
import { getSettings } from '../context.js';
import { badRequest } from '../http/errors.js';
import type { SessionUser } from '../auth.js';

function dirSize(dir: string, limit = 500000): { bytes: number; files: number } {
  let bytes = 0;
  let files = 0;
  const stack = [dir];
  while (stack.length && files < limit) {
    const d = stack.pop()!;
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile()) {
        try {
          bytes += fs.statSync(p).size;
          files++;
        } catch {
          /* vanished */
        }
      }
    }
  }
  return { bytes, files };
}

export class StorageService {
  private cache: { at: number; value: ReturnType<StorageService['computeUsage']> } | null = null;

  constructor(private ctx: AppContext) {}

  userUsage(userId: number): number {
    const db = this.ctx.db;
    return (
      db.scalar('SELECT COALESCE(SUM(size), 0) FROM ipas WHERE owner_id = ?', userId) +
      db.scalar('SELECT COALESCE(SUM(output_size), 0) FROM jobs WHERE user_id = ? AND output_path IS NOT NULL', userId) +
      db.scalar('SELECT COALESCE(SUM(size), 0) FROM tweaks WHERE owner_id = ?', userId) +
      db.scalar("SELECT COALESCE(SUM(size), 0) FROM uploads WHERE user_id = ? AND status = 'receiving'", userId)
    );
  }

  quotaBytes(user: SessionUser): number {
    const mb = user.storageQuotaMb ?? getSettings(this.ctx.db).defaultStorageQuotaMb;
    return mb > 0 ? mb * 1048576 : 0;
  }

  assertQuota(user: SessionUser, extra: number) {
    const q = this.quotaBytes(user);
    if (!q) return;
    const used = this.userUsage(user.id);
    if (used + extra > q) throw badRequest(`This upload would exceed your storage quota (${Math.round(used / 1048576)} of ${Math.round(q / 1048576)} MB used)`);
  }

  private computeUsage() {
    const p = this.ctx.cfg.paths;
    const dirs = Object.fromEntries(
      (['ipas', 'signed', 'uploads', 'tweaks', 'certificates', 'profiles', 'temp', 'backups', 'database', 'logs'] as const).map((k) => [k, { path: p[k], ...dirSize(p[k]) }]),
    );
    let disk: { total: number; free: number } | null = null;
    try {
      const s = fs.statfsSync(this.ctx.cfg.dataDir);
      disk = { total: s.blocks * s.bsize, free: s.bavail * s.bsize };
    } catch {
      disk = null;
    }
    const users = this.ctx.db.all('SELECT id, username, storage_quota_mb FROM users ORDER BY username').map((u) => ({
      id: u.id, username: u.username, bytes: this.userUsage(u.id), quotaMb: u.storage_quota_mb ?? getSettings(this.ctx.db).defaultStorageQuotaMb,
    }));
    const warnings: string[] = [];
    if (disk) {
      const usedPct = 100 * (1 - disk.free / disk.total);
      if (usedPct >= getSettings(this.ctx.db).storageWarningPercent) warnings.push(`The data disk is ${usedPct.toFixed(0)}% full`);
    }
    for (const u of users) if (u.quotaMb > 0 && u.bytes > 0.9 * u.quotaMb * 1048576) warnings.push(`${u.username} uses ${Math.round(u.bytes / 1048576)} of ${u.quotaMb} MB`);
    return { dirs, disk, users, warnings, computedAt: Date.now() };
  }

  usage(fresh = false) {
    if (!fresh && this.cache && Date.now() - this.cache.at < 60000) return this.cache.value;
    const value = this.computeUsage();
    this.cache = { at: Date.now(), value };
    return value;
  }

  /** Applies the retention policy. Active jobs' folders are never touched. */
  cleanup(scope: { temp?: boolean; uploads?: boolean; outputs?: boolean } = { temp: true, uploads: true, outputs: true }) {
    const result = { tempRemoved: 0, uploadsRemoved: 0, outputsRemoved: 0 };
    if (scope.temp) {
      const cutoff = Date.now() - this.ctx.cfg.retention.tempHours * 3600000;
      const active = new Set(this.ctx.db.all("SELECT id FROM jobs WHERE status NOT IN ('completed','failed','cancelled','queued')").map((j) => `job-${j.id}`));
      for (const name of fs.readdirSync(this.ctx.cfg.paths.temp)) {
        if (active.has(name) || name === 'job-assets') continue;
        const p = path.join(this.ctx.cfg.paths.temp, name);
        try {
          if (fs.statSync(p).mtimeMs < cutoff) {
            fs.rmSync(p, { recursive: true, force: true });
            result.tempRemoved++;
          }
        } catch {
          /* vanished */
        }
      }
      // Icons of jobs that no longer exist or are finished.
      const assets = path.join(this.ctx.cfg.paths.temp, 'job-assets');
      if (fs.existsSync(assets)) {
        const referenced = new Set(this.ctx.db.all("SELECT options FROM jobs WHERE status NOT IN ('completed','failed','cancelled')").map((j) => JSON.parse(j.options)?.customize?.iconPath).filter(Boolean));
        for (const f of fs.readdirSync(assets)) {
          const p = path.join(assets, f);
          if (!referenced.has(p) && fs.statSync(p).mtimeMs < cutoff) {
            fs.rmSync(p, { force: true });
            result.tempRemoved++;
          }
        }
      }
    }
    if (scope.uploads) result.uploadsRemoved = this.ctx.uploads.cleanup();
    if (scope.outputs) result.outputsRemoved = this.ctx.jobs.cleanupOutputs();
    this.ctx.db.run('DELETE FROM install_tokens WHERE expires_at < ?', Date.now() - 86400000);
    this.ctx.auth.purgeExpired();
    this.cache = null;
    return result;
  }
}
