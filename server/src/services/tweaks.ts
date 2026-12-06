import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AppContext } from '../context.js';
import { now, type Row } from '../db.js';
import { badRequest, conflict, forbidden, notFound } from '../http/errors.js';
import { hasPerm, type SessionUser } from '../auth.js';
import { analyzeDeb, analyzeDylib, findHookingProvider, type PackageAnalysis } from '../tweaks/analyze.js';
import { parseDeb, PackageError } from '../tweaks/deb.js';
import { sha256File } from './uploads.js';

export interface TweakRecord {
  id: number;
  ownerId: number | null;
  kind: 'deb' | 'dylib' | 'runtime';
  name: string;
  version: string | null;
  originalName: string;
  size: number;
  sha256: string;
  compatible: boolean;
  analysis: PackageAnalysis & { runtimeProvider?: string };
  createdAt: number;
}

function view(r: Row): TweakRecord {
  return {
    id: r.id,
    ownerId: r.owner_id,
    kind: r.kind,
    name: r.name,
    version: r.version,
    originalName: r.original_name,
    size: r.size,
    sha256: r.sha256,
    compatible: !!r.compatible,
    analysis: JSON.parse(r.metadata),
    createdAt: r.created_at,
  };
}

export class TweakService {
  constructor(private ctx: AppContext) {}

  get limits() {
    return { maxEntries: 20000, maxTotalBytes: 512 * 1048576 };
  }

  private row(id: number): Row {
    const r = this.ctx.db.get('SELECT * FROM tweaks WHERE id = ?', id);
    if (!r) throw notFound('Tweak');
    return r;
  }

  /** Users see their own tweaks and the shared hooking runtimes. */
  canUse(user: SessionUser, r: Row) {
    return r.kind === 'runtime' || r.owner_id === user.id;
  }

  list(user: SessionUser) {
    return this.ctx.db.all("SELECT * FROM tweaks WHERE owner_id = ? OR kind = 'runtime' ORDER BY kind = 'runtime', created_at DESC", user.id).map(view);
  }

  get(user: SessionUser, id: number) {
    const r = this.row(id);
    if (!this.canUse(user, r)) throw forbidden();
    return view(r);
  }

  filePath(id: number) {
    return path.join(this.ctx.cfg.paths.tweaks, this.row(id).file_path);
  }

  async importUpload(user: SessionUser, uploadId: string, asRuntime: boolean) {
    if (asRuntime && !hasPerm(user, 'admin.tweaks')) throw forbidden('Only administrators can add hooking runtimes');
    if (!asRuntime && !hasPerm(user, 'tweak.upload')) throw forbidden();
    const up = this.ctx.uploads.take(user, uploadId, asRuntime ? ['runtime'] : ['deb', 'dylib']);
    const isDeb = up.filename.toLowerCase().endsWith('.deb');
    try {
      const data = fs.readFileSync(up.path);
      let analysis: TweakRecord['analysis'];
      if (isDeb) {
        if (asRuntime) {
          const parsed = await parseDeb(data, this.limits);
          const provider = findHookingProvider(parsed);
          if (!provider) throw badRequest('This package does not contain a Substrate-compatible library (libsubstrate, CydiaSubstrate, libellekit or libsubstitute)');
          analysis = { ...(await analyzeDeb(data, this.limits)).analysis, runtimeProvider: provider.path };
          analysis.problems = [];
          analysis.compatible = true;
        } else analysis = (await analyzeDeb(data, this.limits)).analysis;
      } else {
        analysis = analyzeDylib(up.filename, data);
        if (asRuntime) analysis = { ...analysis, runtimeProvider: up.filename, problems: analysis.problems.filter((p) => !/not available inside an app/.test(p)) };
      }
      const sha256 = await sha256File(up.path);
      const owner = asRuntime ? null : user.id;
      const dup = this.ctx.db.get('SELECT id, name FROM tweaks WHERE sha256 = ? AND (owner_id IS ? OR owner_id = ?)', sha256, owner, owner ?? -1);
      if (dup) throw conflict(`This file is already stored as "${dup.name}"`, { existingId: dup.id });
      const file = `${crypto.randomUUID()}${isDeb ? '.deb' : '.dylib'}`;
      fs.renameSync(up.path, path.join(this.ctx.cfg.paths.tweaks, file));
      const id = this.ctx.db.run(
        'INSERT INTO tweaks (owner_id, kind, name, version, original_name, file_path, sha256, size, metadata, created_at, compatible) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        owner, asRuntime ? 'runtime' : isDeb ? 'deb' : 'dylib', analysis.name || up.filename, analysis.version || null, up.filename, file, sha256, up.size,
        JSON.stringify(analysis), now(), analysis.compatible ? 1 : 0,
      ).lastInsertRowid;
      return view(this.row(id));
    } catch (e) {
      if (e instanceof PackageError) throw badRequest(e.message);
      throw e;
    } finally {
      fs.rmSync(up.path, { force: true });
    }
  }

  delete(user: SessionUser, id: number) {
    const r = this.row(id);
    if (r.kind === 'runtime' ? !hasPerm(user, 'admin.tweaks') : r.owner_id !== user.id) throw forbidden();
    fs.rmSync(path.join(this.ctx.cfg.paths.tweaks, r.file_path), { force: true });
    this.ctx.db.run('DELETE FROM tweaks WHERE id = ?', id);
    return r;
  }

  defaultRuntime(): Row | null {
    const preferred = this.ctx.db.getSetting<number | null>('tweaks.defaultRuntime', null);
    if (preferred) {
      const r = this.ctx.db.get("SELECT * FROM tweaks WHERE id = ? AND kind = 'runtime'", preferred);
      if (r) return r;
    }
    return this.ctx.db.get("SELECT * FROM tweaks WHERE kind = 'runtime' ORDER BY created_at DESC") ?? null;
  }

  /** Checks a tweak selection against an IPA before a job is queued (section 13.3). */
  checkSelection(user: SessionUser, tweakIds: number[], target: { archs: string[]; bundleId: string; encrypted: boolean } | null) {
    const problems: string[] = [];
    const warnings: string[] = [];
    const names = new Map<string, string>();
    let needsRuntime = false;
    for (const id of tweakIds) {
      const t = this.get(user, id);
      if (t.kind === 'runtime') {
        problems.push(`${t.name} is a hooking runtime; it is added automatically when needed`);
        continue;
      }
      if (!t.compatible) problems.push(`${t.name}: ${t.analysis.problems.join('; ')}`);
      for (const w of t.analysis.warnings) warnings.push(`${t.name}: ${w}`);
      needsRuntime ||= t.analysis.needsHookingRuntime;
      for (const c of t.analysis.components) {
        const prev = names.get(c.name);
        if (prev && prev !== t.name) problems.push(`${t.name} and ${prev} both contain ${c.name}`);
        names.set(c.name, t.name);
        if (target) {
          const missing = target.archs.filter((a) => !c.archs.includes(a));
          if (missing.length) problems.push(`${t.name}: ${c.name} has no ${missing.join(', ')} slice for this app (it has ${c.archs.join(', ')})`);
          if (c.role === 'tweak' && c.filter) {
            const generic = c.filter.bundles.some((b) => b === 'com.apple.UIKit' || b === 'com.apple.Foundation' || b === target.bundleId);
            if (c.filter.bundles.length && !generic) warnings.push(`${t.name}: ${c.name} targets ${c.filter.bundles.join(', ')}, not ${target.bundleId}; it may not do anything in this app`);
          }
        }
      }
    }
    if (target?.encrypted) problems.push('The app executable is FairPlay-encrypted; tweaks cannot be injected (use a decrypted IPA)');
    if (needsRuntime && !this.defaultRuntime()) problems.push('A selected tweak needs a hooking runtime, but none is configured. An administrator can upload one (for example an ElleKit .deb) under Tweaks → Runtimes');
    return { problems, warnings, needsRuntime };
  }

  // ------------------------------------------------------------ injection configurations

  listConfigs(user: SessionUser) {
    return this.ctx.db.all('SELECT * FROM injection_configs WHERE owner_id = ? ORDER BY updated_at DESC', user.id).map((r) => ({
      id: r.id, name: r.name, tweakIds: JSON.parse(r.tweak_ids) as number[], options: JSON.parse(r.options), createdAt: r.created_at, updatedAt: r.updated_at,
    }));
  }

  saveConfig(user: SessionUser, input: { id?: number; name: string; tweakIds: number[]; options: Record<string, unknown> }) {
    for (const id of input.tweakIds) this.get(user, id);
    if (input.id) {
      const r = this.ctx.db.get('SELECT * FROM injection_configs WHERE id = ?', input.id);
      if (!r || r.owner_id !== user.id) throw notFound('Configuration');
      this.ctx.db.run('UPDATE injection_configs SET name = ?, tweak_ids = ?, options = ?, updated_at = ? WHERE id = ?', input.name, JSON.stringify(input.tweakIds), JSON.stringify(input.options), now(), input.id);
      return input.id;
    }
    return this.ctx.db.run('INSERT INTO injection_configs (owner_id, name, tweak_ids, options, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      user.id, input.name, JSON.stringify(input.tweakIds), JSON.stringify(input.options), now(), now()).lastInsertRowid;
  }

  deleteConfig(user: SessionUser, id: number) {
    const r = this.ctx.db.get('SELECT * FROM injection_configs WHERE id = ?', id);
    if (!r || r.owner_id !== user.id) throw notFound('Configuration');
    this.ctx.db.run('DELETE FROM injection_configs WHERE id = ?', id);
  }
}
