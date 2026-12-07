import fs from 'node:fs';
import path from 'node:path';
import { ArchO, readMachOLayout, isMachOMagic } from '../signing/macho.js';
import { parseSuperBlob } from '../signing/codesign.js';
import { isDict, parsePlistDict, plistToJson, type PlistDict } from '../util/plist.js';
import { parseProfile, profileSummary } from '../signing/profile.js';
import { findNestedBundles, listFiles } from '../signing/signer.js';
import { normalizeIosPng, pngSize } from './png.js';
import { errInfo, logger } from '../diag.js';

const log = logger('ipa');

export interface BinaryInfo {
  path: string;
  archs: string[];
  encryptedArchs: string[];
  fileType: string;
  signed: boolean;
  signatureKind: 'none' | 'adhoc' | 'certificate';
  identifier: string | null;
  teamId: string | null;
  dylibs: string[];
}

export interface IpaInspection {
  appDirName: string;
  appName: string;
  bundleId: string;
  version: string;
  build: string;
  minOs: string;
  executable: string;
  archs: string[];
  encrypted: boolean;
  encryptedBinaries: string[];
  frameworks: string[];
  extensions: { path: string; bundleId: string; extensionPoint: string | null }[];
  watchApps: { path: string; bundleId: string }[];
  binaries: BinaryInfo[];
  mainSignature: { kind: BinaryInfo['signatureKind']; teamId: string | null; entitlements: unknown | null };
  embeddedProfile: ReturnType<typeof profileSummary> | null;
  urlSchemes: string[];
  fileSharing: boolean;
  supportedDevices: string[] | null;
  deviceFamily: number[];
  infoPlist: unknown;
  warnings: string[];
}

const FILETYPES: Record<number, string> = { 2: 'executable', 6: 'dylib', 8: 'bundle' };

export function findAppDir(extractRoot: string): string {
  const payload = path.join(extractRoot, 'Payload');
  if (!fs.existsSync(payload) || !fs.statSync(payload).isDirectory()) throw new Error('The IPA has no Payload folder');
  const apps = fs.readdirSync(payload).filter((n) => n.endsWith('.app') && fs.statSync(path.join(payload, n)).isDirectory());
  if (apps.length === 0) throw new Error('The IPA has no .app bundle in Payload');
  if (apps.length > 1) throw new Error(`The IPA has more than one app in Payload (${apps.join(', ')})`);
  return path.join(payload, apps[0]);
}

function isMachOFile(file: string): boolean {
  const fd = fs.openSync(file, 'r');
  try {
    const b = Buffer.alloc(4);
    return fs.readSync(fd, b, 0, 4, 0) === 4 && isMachOMagic(b);
  } finally {
    fs.closeSync(fd);
  }
}

export function inspectBinary(file: string, rel: string): BinaryInfo {
  const data = fs.readFileSync(file);
  const layout = readMachOLayout(data);
  const info: BinaryInfo = { path: rel, archs: [], encryptedArchs: [], fileType: 'unknown', signed: false, signatureKind: 'none', identifier: null, teamId: null, dylibs: [] };
  for (const s of layout.slices) {
    const a = new ArchO(data.subarray(s.offset, s.offset + s.size));
    info.archs.push(a.arch);
    if (a.encrypted) info.encryptedArchs.push(a.arch);
    info.fileType = FILETYPES[a.filetype] ?? `type ${a.filetype}`;
    if (!info.dylibs.length) info.dylibs = a.dylibs.map((d) => d.name);
    if (a.codeSignature && !info.signed) {
      try {
        const sig = parseSuperBlob(a.buf.subarray(a.codeSignature.dataoff, a.codeSignature.dataoff + a.codeSignature.datasize));
        info.signed = true;
        info.signatureKind = sig.cms ? 'certificate' : 'adhoc';
        info.identifier = sig.codeDirectories[0]?.identifier ?? null;
        info.teamId = sig.codeDirectories[0]?.teamId ?? null;
      } catch (e) {
        log.warn('a binary has a code signature that could not be parsed; treating it as unsigned', { path: rel, err: errInfo(e).message });
        info.signed = false;
      }
    }
  }
  return info;
}

function mainEntitlements(file: string): unknown | null {
  try {
    const data = fs.readFileSync(file);
    const s = readMachOLayout(data).slices[0];
    const a = new ArchO(data.subarray(s.offset, s.offset + s.size));
    if (!a.codeSignature) return null;
    const sig = parseSuperBlob(a.buf.subarray(a.codeSignature.dataoff, a.codeSignature.dataoff + a.codeSignature.datasize));
    return sig.entitlementsXml ? plistToJson(parsePlistDict(sig.entitlementsXml)) : null;
  } catch (e) {
    log.warn('the main binary entitlements could not be read; entitlement comparison will be skipped', { err: errInfo(e).message });
    return null;
  }
}

const str = (v: unknown) => (typeof v === 'string' ? v : '');

export function inspectApp(appDir: string): IpaInspection {
  const warnings: string[] = [];
  const info = parsePlistDict(fs.readFileSync(path.join(appDir, 'Info.plist')));
  const executable = str(info.CFBundleExecutable);
  const bundleId = str(info.CFBundleIdentifier);
  if (!executable || !bundleId) throw new Error('Info.plist has no CFBundleExecutable or CFBundleIdentifier');

  const files = listFiles(appDir);
  const binaries: BinaryInfo[] = [];
  for (const rel of files) {
    if (rel.includes('.dSYM/')) continue;
    const full = path.join(appDir, rel);
    if (fs.statSync(full).size < 28 || !isMachOFile(full)) continue;
    try {
      binaries.push(inspectBinary(full, rel));
    } catch (e) {
      log.warn('a Mach-O file could not be inspected', { path: rel, err: errInfo(e) });
      warnings.push(`${rel}: ${(e as Error).message}`);
    }
  }
  const main = binaries.find((b) => b.path === executable);
  if (!main) throw new Error(`The main executable ${executable} is missing or is not a Mach-O file`);

  const { bundles } = findNestedBundles(appDir);
  const extensions = bundles
    .filter((b) => b.rel.endsWith('.appex'))
    .map((b) => {
      let point: string | null = null;
      try {
        const p = parsePlistDict(fs.readFileSync(path.join(b.dir, 'Info.plist')));
        if (isDict(p.NSExtension) && typeof p.NSExtension.NSExtensionPointIdentifier === 'string') point = p.NSExtension.NSExtensionPointIdentifier;
        else if (isDict(p.EXAppExtensionAttributes) && typeof p.EXAppExtensionAttributes.EXExtensionPointIdentifier === 'string') point = p.EXAppExtensionAttributes.EXExtensionPointIdentifier;
      } catch (e) {
        log.warn('extension Info.plist is unreadable; its extension point is unknown', { path: b.rel, err: errInfo(e).message });
      }
      return { path: b.rel, bundleId: b.bundleId, extensionPoint: point };
    });
  const watchApps = bundles.filter((b) => /(^|\/)Watch\/[^/]+\.app$/.test(b.rel)).map((b) => ({ path: b.rel, bundleId: b.bundleId }));
  const frameworks = bundles.filter((b) => b.rel.endsWith('.framework')).map((b) => b.rel);

  let embeddedProfile: IpaInspection['embeddedProfile'] = null;
  const profPath = path.join(appDir, 'embedded.mobileprovision');
  if (fs.existsSync(profPath)) {
    try {
      embeddedProfile = profileSummary(parseProfile(fs.readFileSync(profPath)));
    } catch (e) {
      log.warn('the IPA embedded.mobileprovision cannot be read', { err: errInfo(e) });
      warnings.push(`embedded.mobileprovision cannot be read: ${(e as Error).message}`);
    }
  }

  const urlSchemes: string[] = [];
  if (Array.isArray(info.CFBundleURLTypes)) {
    for (const t of info.CFBundleURLTypes) if (isDict(t) && Array.isArray(t.CFBundleURLSchemes)) for (const s of t.CFBundleURLSchemes) if (typeof s === 'string') urlSchemes.push(s);
  }
  const encryptedBinaries = binaries.filter((b) => b.encryptedArchs.length).map((b) => b.path);
  if (encryptedBinaries.length) warnings.push(`FairPlay-encrypted executables: ${encryptedBinaries.join(', ')}. They cannot be re-signed or injected; use a decrypted IPA.`);

  return {
    appDirName: path.basename(appDir),
    appName: str(info.CFBundleDisplayName) || str(info.CFBundleName) || executable,
    bundleId,
    version: str(info.CFBundleShortVersionString),
    build: str(info.CFBundleVersion),
    minOs: str(info.MinimumOSVersion),
    executable,
    archs: main.archs,
    encrypted: encryptedBinaries.length > 0,
    encryptedBinaries,
    frameworks,
    extensions,
    watchApps,
    binaries,
    mainSignature: { kind: main.signatureKind, teamId: main.teamId, entitlements: mainEntitlements(path.join(appDir, executable)) },
    embeddedProfile,
    urlSchemes,
    fileSharing: info.UIFileSharingEnabled === true,
    supportedDevices: Array.isArray(info.UISupportedDevices) ? info.UISupportedDevices.map(String) : null,
    deviceFamily: Array.isArray(info.UIDeviceFamily) ? info.UIDeviceFamily.map(Number) : [],
    infoPlist: plistToJson(info),
    warnings,
  };
}

function iconNames(info: PlistDict): string[] {
  const names: string[] = [];
  const add = (v: unknown) => {
    if (!isDict(v)) return;
    const p = v.CFBundlePrimaryIcon;
    if (isDict(p)) {
      if (Array.isArray(p.CFBundleIconFiles)) for (const n of p.CFBundleIconFiles) if (typeof n === 'string') names.push(n);
      if (typeof p.CFBundleIconName === 'string') names.push(p.CFBundleIconName);
    }
  };
  add(info.CFBundleIcons);
  add(info['CFBundleIcons~ipad']);
  if (Array.isArray(info.CFBundleIconFiles)) for (const n of info.CFBundleIconFiles) if (typeof n === 'string') names.push(n);
  if (typeof info.CFBundleIconFile === 'string') names.push(info.CFBundleIconFile);
  return names;
}

/**
 * Finds the largest loose PNG icon and returns it as a standard PNG. Icons that exist only inside
 * Assets.car (compiled asset catalogs) are not extracted; null is returned then.
 */
export function extractIcon(appDir: string): Buffer | null {
  let info: PlistDict;
  try {
    info = parsePlistDict(fs.readFileSync(path.join(appDir, 'Info.plist')));
  } catch (e) {
    log.warn('no app icon: Info.plist is unreadable', { err: errInfo(e).message });
    return null;
  }
  const prefixes = iconNames(info).map((n) => n.replace(/\.png$/i, ''));
  const candidates = fs.readdirSync(appDir).filter((f) => /\.png$/i.test(f) && (prefixes.some((p) => f.startsWith(p)) || /^(AppIcon|Icon)/i.test(f)));
  let best: { buf: Buffer; area: number } | null = null;
  for (const f of candidates) {
    try {
      const buf = normalizeIosPng(fs.readFileSync(path.join(appDir, f)));
      const size = pngSize(buf);
      if (size && (!best || size.width * size.height > best.area)) best = { buf, area: size.width * size.height };
    } catch (e) {
      log.debug('icon candidate skipped', { file: f, err: errInfo(e).message });
    }
  }
  return best?.buf ?? null;
}
