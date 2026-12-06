import fs from 'node:fs';
import path from 'node:path';
import { addLoadDylib, addRpath, ArchO, changeDylibPaths, readMachOLayout, replaceSlices, setIdDylib } from '../signing/macho.js';
import { buildXmlPlist } from '../util/plist.js';
import { canonicalPath, classifyDependency, HOOKING_LIBS, type PackageAnalysis } from './analyze.js';
import type { ParsedDeb } from './deb.js';

export const RUNTIME_FRAMEWORK = 'CydiaSubstrate.framework';
export const RUNTIME_INSTALL_NAME = '@rpath/CydiaSubstrate.framework/CydiaSubstrate';

export interface InjectItem {
  label: string;
  analysis: PackageAnalysis;
  deb?: ParsedDeb;
  dylib?: { name: string; data: Buffer };
}

export interface InjectOptions {
  /** Load the tweaks with LC_LOAD_WEAK_DYLIB so a missing file does not stop the app from starting. */
  weak: boolean;
  runtime: { label: string; data: Buffer } | null;
  minOs: string;
}

export interface InjectReport {
  injected: string[];
  installed: string[];
  rewrites: string[];
  warnings: string[];
}

export class InjectionError extends Error {}

/** Applies an edit to every slice of a (fat or thin) Mach-O buffer. */
export function editSlices(data: Buffer, fn: (slice: Buffer, a: ArchO) => Buffer): Buffer {
  const layout = readMachOLayout(data);
  const slices = layout.slices.map((s) => {
    const slice = data.subarray(s.offset, s.offset + s.size);
    return fn(slice, new ArchO(slice));
  });
  return replaceSlices(data, slices);
}

function archsOf(data: Buffer): string[] {
  const layout = readMachOLayout(data);
  return layout.slices.map((s) => new ArchO(data.subarray(s.offset, s.offset + s.size)).arch);
}

function frameworkInfoPlist(name: string, id: string, minOs: string): string {
  return buildXmlPlist({
    CFBundleDevelopmentRegion: 'en',
    CFBundleExecutable: name,
    CFBundleIdentifier: id,
    CFBundleInfoDictionaryVersion: '6.0',
    CFBundleName: name,
    CFBundlePackageType: 'FMWK',
    CFBundleShortVersionString: '1.0',
    CFBundleSupportedPlatforms: ['iPhoneOS'],
    CFBundleVersion: '1',
    MinimumOSVersion: minOs,
  });
}

/**
 * Injects tweaks into an extracted .app: copies libraries and frameworks into Frameworks/,
 * rewrites their dependency paths so they resolve inside the bundle, bundles one hooking
 * runtime when needed and adds load commands to the main executable. Signing happens afterwards.
 */
export function injectTweaks(appDir: string, executable: string, items: InjectItem[], o: InjectOptions): InjectReport {
  const report: InjectReport = { injected: [], installed: [], rewrites: [], warnings: [] };
  const fwDir = path.join(appDir, 'Frameworks');
  fs.mkdirSync(fwDir, { recursive: true });
  const exePath = path.join(appDir, executable);
  const mainArchs = archsOf(fs.readFileSync(exePath));

  // 1. Plan install locations: dylibs flat in Frameworks/, frameworks as bundles.
  interface Planned { label: string; dest: string; installName: string; data: Buffer; isTweak: boolean; frameworkFiles?: { rel: string; data: Buffer }[] }
  const planned: Planned[] = [];
  const byName = new Map<string, string>(); // basename -> install name
  const claimed = new Map<string, { label: string; size: number }>();
  const claim = (dest: string, label: string, data: Buffer) => {
    const prev = claimed.get(dest.toLowerCase());
    if (prev) throw new InjectionError(`${label} and ${prev.label} both install ${path.relative(appDir, dest)}; remove one of them`);
    if (fs.existsSync(dest)) throw new InjectionError(`${path.relative(appDir, dest)} already exists in the app; it may already contain this tweak`);
    claimed.set(dest.toLowerCase(), { label, size: data.length });
  };

  for (const item of items) {
    if (!item.analysis.compatible) throw new InjectionError(`${item.label} is not compatible: ${item.analysis.problems.join('; ')}`);
    if (item.dylib) {
      const dest = path.join(fwDir, item.dylib.name);
      claim(dest, item.label, item.dylib.data);
      planned.push({ label: item.label, dest, installName: `@rpath/${item.dylib.name}`, data: item.dylib.data, isTweak: true });
      byName.set(item.dylib.name, `@rpath/${item.dylib.name}`);
      continue;
    }
    const deb = item.deb!;
    const files = new Map(deb.entries.filter((e) => e.type === 'file').map((e) => [canonicalPath(e.path).path, e.data!]));
    for (const comp of item.analysis.components) {
      const data = files.get(comp.path);
      if (!data) continue;
      if (comp.role === 'framework') continue;
      const dest = path.join(fwDir, comp.name);
      claim(dest, item.label, data);
      planned.push({ label: item.label, dest, installName: `@rpath/${comp.name}`, data, isTweak: comp.role === 'tweak' });
      byName.set(comp.name, `@rpath/${comp.name}`);
    }
    for (const fw of item.analysis.frameworks) {
      const prefix = `Library/Frameworks/${fw}/`;
      const fwFiles = [...files].filter(([p]) => p.startsWith(prefix)).map(([p, d]) => ({ rel: p.slice(prefix.length), data: d }));
      const binName = fw.replace(/\.framework$/, '');
      const bin = fwFiles.find((f) => f.rel === binName);
      const dest = path.join(fwDir, fw);
      if (!bin) {
        report.warnings.push(`${item.label}: ${fw} has no binary named ${binName}; copied as resources only`);
      }
      claim(dest, item.label, bin?.data ?? Buffer.alloc(0));
      planned.push({ label: item.label, dest, installName: `@rpath/${fw}/${binName}`, data: bin?.data ?? Buffer.alloc(0), isTweak: false, frameworkFiles: fwFiles });
      if (bin) byName.set(binName, `@rpath/${fw}/${binName}`);
    }
    for (const rb of item.analysis.resourceBundles) {
      const prefix = `Library/Application Support/${rb}/`;
      const dest = path.join(appDir, rb);
      if (fs.existsSync(dest)) {
        report.warnings.push(`${rb} already exists in the app; not overwritten`);
        continue;
      }
      for (const [p, d] of files) {
        if (!p.startsWith(prefix)) continue;
        const target = path.join(dest, ...p.slice(prefix.length).split('/'));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, d);
      }
      report.installed.push(rb);
    }
  }

  // 2. Hooking runtime, once for all tweaks.
  const needsRuntime = items.some((i) => i.analysis.needsHookingRuntime);
  let runtimeName: string | null = null;
  const existingRuntime = path.join(fwDir, RUNTIME_FRAMEWORK, 'CydiaSubstrate');
  if (needsRuntime) {
    if (fs.existsSync(existingRuntime)) {
      runtimeName = RUNTIME_INSTALL_NAME;
      report.warnings.push(`The app already contains ${RUNTIME_FRAMEWORK}; it is used as the hooking runtime`);
    } else if (o.runtime) {
      const dir = path.join(fwDir, RUNTIME_FRAMEWORK);
      fs.mkdirSync(dir, { recursive: true });
      let data = editSlices(o.runtime.data, (s) => setIdDylib(s, RUNTIME_INSTALL_NAME));
      // The runtime may itself reference its own Substrate-style aliases; point them at itself.
      data = editSlices(data, (s, a) => {
        const map = new Map<string, string>();
        for (const d of a.dylibs) if (HOOKING_LIBS.has(path.posix.basename(d.name))) map.set(d.name, RUNTIME_INSTALL_NAME);
        return changeDylibPaths(s, map).buf;
      });
      fs.writeFileSync(path.join(dir, 'CydiaSubstrate'), data, { mode: 0o755 });
      fs.writeFileSync(path.join(dir, 'Info.plist'), frameworkInfoPlist('CydiaSubstrate', 'org.vesper.hookingruntime', o.minOs));
      runtimeName = RUNTIME_INSTALL_NAME;
      report.installed.push(`Frameworks/${RUNTIME_FRAMEWORK} (${o.runtime.label})`);
    } else {
      throw new InjectionError('A selected tweak needs a hooking runtime (Substrate API), but no runtime is configured. An administrator can upload one (for example an ElleKit .deb) under Tweaks → Runtimes.');
    }
  }

  // 3. Write binaries with rewritten install names and dependencies.
  const resolveDep = (name: string): string | null => {
    const base = path.posix.basename(name);
    if (HOOKING_LIBS.has(base)) return runtimeName;
    const cls = classifyDependency(name, new Set(byName.keys()));
    if (cls === 'bundled') return byName.get(base) ?? null;
    return null;
  };
  for (const p of planned) {
    if (p.frameworkFiles) {
      for (const f of p.frameworkFiles) {
        const target = path.join(p.dest, ...f.rel.split('/'));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, f.data);
      }
    }
    if (!p.data.length) continue;
    const archs = archsOf(p.data);
    const missing = mainArchs.filter((a) => !archs.includes(a));
    if (missing.length) throw new InjectionError(`${p.label}: ${path.basename(p.dest)} has no ${missing.join(', ')} slice, which the app's executable needs (it has ${archs.join(', ')})`);
    let data = editSlices(p.data, (s) => setIdDylib(s, p.installName));
    data = editSlices(data, (s, a) => {
      const map = new Map<string, string>();
      for (const d of a.dylibs) {
        const target = resolveDep(d.name);
        if (target && target !== d.name) map.set(d.name, target);
      }
      const r = changeDylibPaths(s, map);
      for (const c of r.changed) if (!report.rewrites.includes(`${path.basename(p.dest)}: ${c}`)) report.rewrites.push(`${path.basename(p.dest)}: ${c}`);
      return r.buf;
    });
    const out = p.frameworkFiles ? path.join(p.dest, path.basename(p.installName)) : p.dest;
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, data, { mode: 0o755 });
    if (p.frameworkFiles && !fs.existsSync(path.join(p.dest, 'Info.plist'))) {
      const n = path.basename(p.installName);
      fs.writeFileSync(path.join(p.dest, 'Info.plist'), frameworkInfoPlist(n, `org.vesper.injected.${n.replace(/[^A-Za-z0-9.-]/g, '-')}`, o.minOs));
    }
    report.installed.push(path.relative(appDir, out).split(path.sep).join('/'));
  }

  // 4. Load the tweaks from the main executable.
  let exe: Buffer = fs.readFileSync(exePath);
  exe = editSlices(exe, (s) => addRpath(s, '@executable_path/Frameworks'));
  for (const p of planned.filter((x) => x.isTweak)) {
    exe = editSlices(exe, (s) => addLoadDylib(s, p.installName, o.weak));
    report.injected.push(p.installName);
  }
  fs.writeFileSync(exePath, exe, { mode: 0o755 });
  return report;
}
