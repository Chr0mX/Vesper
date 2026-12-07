import path from 'node:path';
import { ArchO, isMachOMagic, readMachOLayout, MH_DYLIB, MH_BUNDLE } from '../signing/macho.js';
import { parseDeb, PackageError, type ParsedDeb, type TarEntry, type TarLimits } from './deb.js';
import { parsePlistDict, isDict } from '../util/plist.js';
import { errInfo, logger } from '../diag.js';

const log = logger('tweaks');

/** Library names that a bundled hooking runtime (Substrate API) can stand in for. */
export const HOOKING_LIBS = new Set(['CydiaSubstrate', 'libsubstrate.dylib', 'libsubstitute.dylib', 'libhooker.dylib', 'libellekit.dylib', 'libblackjack.dylib']);
const HOOKING_PACKAGES = new Set(['mobilesubstrate', 'com.saurik.substrate', 'com.ex.substitute', 'com.ex.libsubstitute', 'org.coolstar.libhooker', 'ellekit', 'com.evelyneee.ellekit', 'org.coolstar.libhooker-oldabi']);
const IGNORABLE_PACKAGES = new Set(['firmware', 'cy+cpu.arm64', 'cy+cpu.arm64e', 'cy+model.iphone', 'cy+model.ipad']);
/** Common jailbreak libraries installed under /usr/lib; they do not exist on a stock device. */
const JAILBREAK_USR_LIBS = new Set(['librocketbootstrap.dylib', 'libcolorpicker.dylib', 'libactivator.dylib', 'libsparkapplist.dylib', 'libgcuniversal.dylib', 'libmryipc.dylib', 'libnotifications.dylib', 'libsandy.dylib', 'libkrw.dylib', 'libjailbreak.dylib', 'libapplist.dylib', 'libflipswitch.dylib', 'libcephei.dylib', 'libsparkcolourpicker.dylib']);
const SETTINGS_ONLY_PACKAGES = new Set(['preferenceloader', 'com.creaturesurvive.altlist', 'com.opa334.altlist']);

export type DepClass = 'system' | 'hooking' | 'bundled' | 'missing';

export interface MachOComponent {
  /** Canonical path inside the package (rootless prefix removed). */
  path: string;
  name: string;
  role: 'tweak' | 'library' | 'framework' | 'other';
  archs: string[];
  fileType: 'dylib' | 'bundle' | 'executable' | 'other';
  installName: string | null;
  dependencies: { name: string; weak: boolean; class: DepClass }[];
  filter: { bundles: string[]; executables: string[]; classes: string[] } | null;
  signed: boolean;
}

export interface PackageAnalysis {
  kind: 'deb' | 'dylib';
  identifier: string;
  name: string;
  version: string;
  architecture: string;
  maintainer: string;
  description: string;
  depends: string[];
  control: Record<string, string>;
  rootless: boolean;
  scheme: 'rootful' | 'rootless' | 'roothide' | 'unknown';
  maintainerScripts: string[];
  files: { path: string; size: number; type: string }[];
  components: MachOComponent[];
  frameworks: string[];
  resourceBundles: string[];
  ignored: { path: string; reason: string }[];
  needsHookingRuntime: boolean;
  hookingRuntimeProvider: string | null;
  compatible: boolean;
  problems: string[];
  warnings: string[];
  dataCompression: string;
}

export function canonicalPath(p: string): { path: string; rootless: boolean } {
  if (p.startsWith('var/jb/')) return { path: p.slice(7), rootless: true };
  if (p === 'var/jb') return { path: '', rootless: true };
  return { path: p, rootless: false };
}

function isMachO(data: Buffer | null): boolean {
  return !!data && data.length >= 28 && isMachOMagic(data.subarray(0, 4));
}

/** Classifies a dependency name for a binary inside a package. */
export function classifyDependency(dep: string, packageBinaryNames: Set<string>): DepClass {
  const base = path.posix.basename(dep);
  if (HOOKING_LIBS.has(base)) return 'hooking';
  if (packageBinaryNames.has(base)) return 'bundled';
  if (dep.startsWith('/System/Library/') || dep.startsWith('/usr/lib/swift/')) return 'system';
  if (dep.startsWith('/usr/lib/')) return JAILBREAK_USR_LIBS.has(base) ? 'missing' : 'system';
  if (dep.startsWith('/var/jb/') || dep.startsWith('/Library/') || dep.startsWith('/usr/local/')) return 'missing';
  if (dep.startsWith('@rpath/') || dep.startsWith('@executable_path/') || dep.startsWith('@loader_path/')) return 'missing';
  return 'missing';
}

export function machOComponent(p: string, data: Buffer, packageBinaryNames: Set<string>, role: MachOComponent['role']): MachOComponent {
  const layout = readMachOLayout(data);
  const archs: string[] = [];
  const deps = new Map<string, boolean>();
  let installName: string | null = null;
  let fileType: MachOComponent['fileType'] = 'other';
  let signed = false;
  for (const s of layout.slices) {
    const a = new ArchO(data.subarray(s.offset, s.offset + s.size));
    archs.push(a.arch);
    installName ??= a.idDylib;
    fileType = a.filetype === MH_DYLIB ? 'dylib' : a.filetype === MH_BUNDLE ? 'bundle' : a.isExecutable ? 'executable' : 'other';
    signed ||= !!a.codeSignature;
    for (const d of a.dylibs) deps.set(d.name, d.weak);
  }
  return {
    path: p,
    name: path.posix.basename(p),
    role,
    archs,
    fileType,
    installName,
    dependencies: [...deps].map(([name, weak]) => ({ name, weak, class: classifyDependency(name, packageBinaryNames) })),
    filter: null,
    signed,
  };
}

function parseFilter(data: Buffer | null): MachOComponent['filter'] {
  if (!data) return null;
  try {
    const p = parsePlistDict(data);
    const f = isDict(p.Filter) ? p.Filter : {};
    const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
    return { bundles: list(f.Bundles), executables: list(f.Executables), classes: list(f.Classes) };
  } catch (e) {
    log.warn('a tweak .plist filter could not be parsed; the tweak will be injected without a filter', { err: errInfo(e).message });
    return null;
  }
}

const TWEAK_DIRS = ['Library/MobileSubstrate/DynamicLibraries/', 'usr/lib/TweakInject/'];

export async function analyzeDeb(buf: Buffer, limits: TarLimits): Promise<{ analysis: PackageAnalysis; parsed: ParsedDeb }> {
  const parsed = await parseDeb(buf, limits);
  const c = parsed.control;
  const problems: string[] = [];
  const warnings: string[] = [];
  const ignored: PackageAnalysis['ignored'] = [];
  let rootless = false;

  const canon = new Map<string, TarEntry>();
  for (const e of parsed.entries) {
    const cp = canonicalPath(e.path);
    rootless ||= cp.rootless;
    if (cp.path) canon.set(cp.path, e);
  }
  const binaryNames = new Set<string>();
  for (const [p, e] of canon) if (e.type === 'file' && isMachO(e.data)) binaryNames.add(path.posix.basename(p));
  // Symlinks to binaries in the package also satisfy dependencies by their own name.
  for (const [p, e] of canon) if (e.type === 'symlink' && e.linkName && binaryNames.has(path.posix.basename(e.linkName))) binaryNames.add(path.posix.basename(p));

  const components: MachOComponent[] = [];
  const frameworks = new Set<string>();
  const resourceBundles = new Set<string>();
  for (const [p, e] of canon) {
    if (e.type === 'symlink') continue;
    if (e.type === 'hardlink' || e.type === 'other') {
      ignored.push({ path: p, reason: `unsupported entry type (${e.type})` });
      continue;
    }
    if (e.type !== 'file') continue;
    const fw = /^Library\/Frameworks\/([^/]+\.framework)\//.exec(p);
    if (fw) frameworks.add(fw[1]);
    const rb = /^Library\/Application Support\/([^/]+\.bundle)\//.exec(p);
    if (rb) resourceBundles.add(rb[1]);
    if (isMachO(e.data)) {
      let role: MachOComponent['role'] = 'other';
      if (TWEAK_DIRS.some((d) => p.startsWith(d)) && p.endsWith('.dylib')) role = 'tweak';
      else if (fw) role = 'framework';
      else if (p.startsWith('usr/lib/') || p.startsWith('Library/')) role = 'library';
      try {
        const comp = machOComponent(p, e.data!, binaryNames, role);
        if (role === 'tweak') comp.filter = parseFilter(canon.get(p.replace(/\.dylib$/, '.plist'))?.data ?? null);
        if (role === 'other') ignored.push({ path: p, reason: 'executable or plug-in outside the tweak folders (not injected)' });
        else if (p.startsWith('Library/PreferenceBundles/')) ignored.push({ path: p, reason: 'Settings preference bundle (the Settings app is not part of the IPA)' });
        else components.push(comp);
      } catch (err) {
        log.warn('tweak file is not a readable Mach-O', { path: p, err: errInfo(err) });
        problems.push(`${p}: not a readable Mach-O (${(err as Error).message})`);
      }
    } else if (p.startsWith('Library/PreferenceLoader/') || p.startsWith('Library/PreferenceBundles/')) {
      ignored.push({ path: p, reason: 'Settings integration (not available inside a sideloaded app)' });
    } else if (p.startsWith('Library/LaunchDaemons/') || p.startsWith('etc/')) {
      ignored.push({ path: p, reason: 'system service or configuration (cannot run inside an app)' });
    }
  }

  const tweaks = components.filter((x) => x.role === 'tweak');
  if (!tweaks.length) problems.push('No tweak library found (expected a .dylib in Library/MobileSubstrate/DynamicLibraries or usr/lib/TweakInject)');
  for (const comp of components) {
    if (!comp.archs.some((a) => a === 'arm64' || a === 'arm64e')) problems.push(`${comp.path} has no arm64 or arm64e slice (${comp.archs.join(', ')})`);
    for (const d of comp.dependencies) if (d.class === 'missing' && !d.weak) problems.push(`${comp.path} needs ${d.name}, which this package does not provide`);
    for (const d of comp.dependencies) if (d.class === 'missing' && d.weak) warnings.push(`${comp.path} weakly links ${d.name}, which is not provided; features using it will not work`);
  }
  const needsHooking = components.some((x) => x.dependencies.some((d) => d.class === 'hooking')) || c.depends.some((d) => HOOKING_PACKAGES.has(depName(d)));
  for (const d of c.depends) {
    const n = depName(d);
    if (HOOKING_PACKAGES.has(n) || IGNORABLE_PACKAGES.has(n) || n.startsWith('cy+')) continue;
    if (SETTINGS_ONLY_PACKAGES.has(n)) warnings.push(`Depends on ${n} (Settings integration only); the tweak's settings page will not be available`);
    else warnings.push(`Depends on package ${d}; it is not bundled. If the tweak links against it, inject that package too or the app may crash`);
  }
  if (parsed.maintainerScripts.length) warnings.push(`Maintainer scripts (${parsed.maintainerScripts.join(', ')}) were not run; Vesper never executes package scripts`);
  if (resourceBundles.size) warnings.push(`Resource bundles (${[...resourceBundles].join(', ')}) are copied into the app, but a tweak that loads them from an absolute jailbreak path will not find them`);

  const arch = c.architecture;
  const scheme: PackageAnalysis['scheme'] = arch === 'iphoneos-arm64' || rootless ? 'rootless' : arch === 'iphoneos-arm64e' ? 'roothide' : arch === 'iphoneos-arm' ? 'rootful' : 'unknown';
  return {
    parsed,
    analysis: {
      kind: 'deb',
      identifier: c.package,
      name: c.name || c.package,
      version: c.version,
      architecture: arch,
      maintainer: c.maintainer,
      description: c.description,
      depends: c.depends,
      control: c.fields,
      rootless,
      scheme,
      maintainerScripts: parsed.maintainerScripts,
      files: parsed.entries.slice(0, 5000).map((e) => ({ path: e.path, size: e.size, type: e.type })),
      components,
      frameworks: [...frameworks],
      resourceBundles: [...resourceBundles],
      ignored,
      needsHookingRuntime: needsHooking,
      hookingRuntimeProvider: null,
      compatible: problems.length === 0,
      problems,
      warnings,
      dataCompression: parsed.dataCompression,
    },
  };
}

export function depName(d: string): string {
  return d.split('|')[0].trim().split(/[\s(]/)[0].toLowerCase();
}

export function analyzeDylib(name: string, data: Buffer): PackageAnalysis {
  if (!isMachO(data)) throw new PackageError('The file is not a Mach-O library');
  const comp = machOComponent(name, data, new Set(), 'tweak');
  const problems: string[] = [];
  const warnings: string[] = [];
  if (comp.fileType !== 'dylib') problems.push(`The file is a Mach-O ${comp.fileType}, not a dynamic library`);
  if (!comp.archs.some((a) => a === 'arm64' || a === 'arm64e')) problems.push(`No arm64 or arm64e slice (${comp.archs.join(', ')})`);
  for (const d of comp.dependencies) {
    if (d.class === 'missing') (d.weak ? warnings : problems).push(`Links ${d.name}, which is not available inside an app; upload it as another tweak or a .deb that provides it`);
  }
  return {
    kind: 'dylib',
    identifier: name,
    name: name.replace(/\.dylib$/, ''),
    version: '',
    architecture: comp.archs.join(', '),
    maintainer: '',
    description: '',
    depends: [],
    control: {},
    rootless: false,
    scheme: 'unknown',
    maintainerScripts: [],
    files: [{ path: name, size: data.length, type: 'file' }],
    components: [comp],
    frameworks: [],
    resourceBundles: [],
    ignored: [],
    needsHookingRuntime: comp.dependencies.some((d) => d.class === 'hooking'),
    hookingRuntimeProvider: null,
    compatible: problems.length === 0,
    problems,
    warnings,
    dataCompression: 'none',
  };
}

/** Locates the Substrate-API provider inside a runtime package (e.g. ElleKit): the binary behind libsubstrate/CydiaSubstrate. */
export function findHookingProvider(parsed: ParsedDeb): { path: string; data: Buffer } | null {
  const files = new Map<string, TarEntry>();
  for (const e of parsed.entries) files.set(canonicalPath(e.path).path, e);
  const resolve = (p: string, depth = 0): TarEntry | null => {
    const e = files.get(p);
    if (!e || depth > 8) return null;
    if (e.type === 'file') return e;
    if (e.type === 'symlink' && e.linkName) {
      const target = e.linkName.startsWith('/') ? canonicalPath(e.linkName.slice(1)).path : path.posix.normalize(path.posix.join(path.posix.dirname(p), e.linkName));
      return resolve(target, depth + 1);
    }
    return null;
  };
  const preferred = ['usr/lib/libsubstrate.dylib', 'Library/Frameworks/CydiaSubstrate.framework/CydiaSubstrate', 'usr/lib/libellekit.dylib', 'usr/lib/libsubstitute.dylib'];
  for (const p of preferred) {
    const e = resolve(p);
    if (e?.data && isMachO(e.data)) return { path: canonicalPath(e.path).path, data: e.data };
  }
  for (const [p, e] of files) {
    if (e.type === 'file' && HOOKING_LIBS.has(path.posix.basename(p)) && isMachO(e.data)) return { path: p, data: e.data! };
  }
  return null;
}
