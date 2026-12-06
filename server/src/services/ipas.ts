import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AppContext } from '../context.js';
import { now, type Row } from '../db.js';
import { badRequest, conflict, forbidden, notFound } from '../http/errors.js';
import { hasPerm, type SessionUser } from '../auth.js';
import { extractZip, listZip } from '../archive/zip.js';
import { extractIcon, findAppDir, inspectApp, type IpaInspection } from '../ipa/inspect.js';
import { sha256File } from './uploads.js';

function view(r: Row) {
  const meta = JSON.parse(r.metadata) as Partial<IpaInspection>;
  return {
    id: r.id,
    ownerId: r.owner_id,
    label: r.label,
    originalName: r.original_name,
    size: r.size,
    sha256: r.sha256,
    bundleId: r.bundle_id,
    appName: r.app_name,
    version: r.version,
    build: r.build,
    minOs: r.min_os,
    archs: JSON.parse(r.archs) as string[],
    encrypted: !!r.encrypted,
    hasWatchApp: !!r.has_watch_app,
    extensionCount: r.extension_count,
    hasIcon: !!r.icon_path,
    createdAt: r.created_at,
    executable: r.executable,
    warnings: meta.warnings ?? [],
  };
}

/** Selects the files inspection needs, so large IPAs are not fully extracted just to read metadata. */
export function inspectionFilter(rel: string): boolean {
  if (!rel.startsWith('Payload/')) return false;
  const base = rel.slice(rel.lastIndexOf('/') + 1);
  if (base === 'Info.plist' || base === 'embedded.mobileprovision') return true;
  if (/\.png$/i.test(base) && rel.split('/').length === 3) return true;
  if (/\.dylib$/i.test(base)) return true;
  // Executables have no extension: the app's, extensions', frameworks' and helper tools.
  return !base.includes('.') && !rel.includes('.lproj/') && !rel.includes('/_CodeSignature/');
}

export class IpaService {
  constructor(private ctx: AppContext) {}

  private row(user: SessionUser, id: number): Row {
    const r = this.ctx.db.get('SELECT * FROM ipas WHERE id = ?', id);
    if (!r) throw notFound('IPA');
    if (r.owner_id !== user.id) throw forbidden();
    return r;
  }

  get(user: SessionUser, id: number) {
    const r = this.row(user, id);
    return { ...view(r), inspection: JSON.parse(r.metadata) as IpaInspection };
  }

  filePath(user: SessionUser, id: number) {
    const r = this.row(user, id);
    return { path: path.join(this.ctx.cfg.paths.ipas, r.path), name: r.original_name, size: r.size };
  }

  iconPath(user: SessionUser, id: number): string | null {
    const r = this.row(user, id);
    return r.icon_path ? path.join(this.ctx.cfg.paths.ipas, r.icon_path) : null;
  }

  list(user: SessionUser, q: { search?: string; sort?: string; encrypted?: boolean }) {
    const where = ['owner_id = ?'];
    const params: (string | number)[] = [user.id];
    if (q.search) {
      where.push('(label LIKE ? OR bundle_id LIKE ? OR app_name LIKE ? OR original_name LIKE ?)');
      const s = `%${q.search.replace(/[%_]/g, '')}%`;
      params.push(s, s, s, s);
    }
    if (q.encrypted !== undefined) {
      where.push('encrypted = ?');
      params.push(q.encrypted ? 1 : 0);
    }
    const order = ({ name: 'label COLLATE NOCASE ASC', size: 'size DESC', oldest: 'created_at ASC' } as Record<string, string>)[q.sort ?? ''] ?? 'created_at DESC';
    return this.ctx.db.all(`SELECT * FROM ipas WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT 500`, ...params).map(view);
  }

  async importUpload(user: SessionUser, uploadId: string, opts: { label?: string; allowDuplicate?: boolean }) {
    const up = this.ctx.uploads.take(user, uploadId, ['ipa']);
    const sha256 = await sha256File(up.path);
    const dup = this.ctx.db.get('SELECT id, label FROM ipas WHERE owner_id = ? AND sha256 = ?', user.id, sha256);
    if (dup && !opts.allowDuplicate) {
      fs.rmSync(up.path, { force: true });
      throw conflict(`You already uploaded this IPA as "${dup.label}"`, { existingId: dup.id });
    }
    const stored = `${crypto.randomUUID()}.ipa`;
    const dest = path.join(this.ctx.cfg.paths.ipas, stored);
    fs.renameSync(up.path, dest);
    try {
      const { inspection, icon } = await this.inspectFile(dest);
      let iconFile: string | null = null;
      if (icon) {
        iconFile = stored.replace(/\.ipa$/, '.png');
        fs.writeFileSync(path.join(this.ctx.cfg.paths.ipas, iconFile), icon);
      }
      const id = this.ctx.db.run(
        `INSERT INTO ipas (owner_id, label, original_name, size, sha256, path, bundle_id, app_name, version, build, min_os, archs, encrypted, has_watch_app, extension_count, metadata, icon_path, created_at, executable)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        user.id, (opts.label || inspection.appName || up.filename).slice(0, 120), up.filename, up.size, sha256, stored, inspection.bundleId, inspection.appName,
        inspection.version, inspection.build, inspection.minOs, JSON.stringify(inspection.archs), inspection.encrypted ? 1 : 0, inspection.watchApps.length ? 1 : 0,
        inspection.extensions.length, JSON.stringify(inspection), iconFile, now(), inspection.executable,
      ).lastInsertRowid;
      return { ipa: this.get(user, id), duplicateOf: dup?.id ?? null };
    } catch (e) {
      fs.rmSync(dest, { force: true });
      if (e instanceof Error && !(e as { status?: number }).status) throw badRequest(`The IPA could not be read: ${e.message}`);
      throw e;
    }
  }

  async inspectFile(file: string): Promise<{ inspection: IpaInspection; icon: Buffer | null }> {
    const listing = await listZip(file, this.ctx.cfg.limits.maxArchiveEntries);
    const apps = new Set(listing.map((e) => /^Payload\/([^/]+\.app)\//.exec(e.name)?.[1]).filter(Boolean));
    if (!apps.size) throw new Error('The archive has no Payload/*.app folder; it is not an IPA');
    const temp = fs.mkdtempSync(path.join(this.ctx.cfg.paths.temp, 'inspect-'));
    try {
      await extractZip(file, temp, {
        maxEntries: this.ctx.cfg.limits.maxArchiveEntries,
        maxTotalBytes: this.ctx.cfg.limits.maxExtractedMB * 1048576,
        filter: inspectionFilter,
      });
      const appDir = findAppDir(temp);
      return { inspection: inspectApp(appDir), icon: extractIcon(appDir) };
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  }

  rename(user: SessionUser, id: number, label: string) {
    this.row(user, id);
    this.ctx.db.run('UPDATE ipas SET label = ? WHERE id = ?', label.slice(0, 120), id);
  }

  delete(user: SessionUser, id: number) {
    const r = this.row(user, id);
    const active = this.ctx.db.scalar("SELECT COUNT(*) AS n FROM jobs WHERE ipa_id = ? AND status NOT IN ('completed','failed','cancelled')", id);
    if (active) throw conflict('The IPA is used by a running or queued job');
    fs.rmSync(path.join(this.ctx.cfg.paths.ipas, r.path), { force: true });
    if (r.icon_path) fs.rmSync(path.join(this.ctx.cfg.paths.ipas, r.icon_path), { force: true });
    this.ctx.db.run('DELETE FROM ipas WHERE id = ?', id);
    return r;
  }

  history(user: SessionUser, id: number) {
    this.row(user, id);
    return this.ctx.db.all('SELECT id, status, created_at, finished_at, output_name, error FROM jobs WHERE ipa_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT 100', id, user.id);
  }

  adminAll(user: SessionUser) {
    if (!hasPerm(user, 'admin.storage')) throw forbidden();
    return this.ctx.db.all('SELECT i.*, u.username FROM ipas i JOIN users u ON u.id = i.owner_id ORDER BY i.created_at DESC LIMIT 1000').map((r) => ({ ...view(r), username: r.username }));
  }
}
