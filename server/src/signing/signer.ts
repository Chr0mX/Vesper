import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ArchO, parseSlices, prepareSignatureSpace, readMachOLayout, replaceSlices, signatureAllocation, isMachOMagic, MH_EXECUTE } from './macho.js';
import {
  buildCodeDirectory, buildDerEntitlementsBlob, buildEntitlementsBlob, buildRequirements, buildSuperBlob, wrapCms, hash,
  CS_EXECSEG_ALLOW_UNSIGNED, CS_EXECSEG_MAIN_BINARY, CSSLOT_ALTERNATE_CODEDIRECTORIES, CSSLOT_CODEDIRECTORY, CSSLOT_DER_ENTITLEMENTS,
  CSSLOT_ENTITLEMENTS, CSSLOT_REQUIREMENTS, CSSLOT_SIGNATURESLOT, CSSLOT_INFOSLOT, CSSLOT_RESOURCEDIR,
} from './codesign.js';
import { buildCodeSignCms, cdHashesPlist } from './cms.js';
import { buildXmlPlist, isDict, parsePlistDict, PlistReal, sortedDict, type PlistDict, type PlistValue } from '../util/plist.js';
import { bundleIdMatches, type ProvisioningProfile } from './profile.js';
import { errInfo, logger } from '../diag.js';

const log = logger('signing');

export const EMPTY_ENTITLEMENTS =
  '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict/>\n</plist>\n';

export type HashMode = 'sha256' | 'dual';

export interface SignerKey {
  certDer: Buffer;
  privateKey: crypto.KeyObject;
  chainDer: Buffer[];
  subjectCN: string;
  teamId: string;
}

export interface MachOSignOptions {
  key: SignerKey;
  identifier: string;
  infoPlist: Buffer | null;
  codeResources: Buffer | null;
  /** Entitlements XML for executables. Non-executables always get an empty dictionary. */
  entitlementsXml: string | null;
  hashMode: HashMode;
  signingTime?: Date;
}

function signSlice(slice: Buffer, o: MachOSignOptions): Buffer {
  const a = new ArchO(slice);
  if (a.encrypted) throw new Error(`The ${a.arch} slice is FairPlay-encrypted (cryptid=${a.encryption!.cryptid}); it cannot be re-signed`);
  const isExec = a.filetype === MH_EXECUTE;
  const entXml = isExec ? o.entitlementsXml ?? EMPTY_ENTITLEMENTS : EMPTY_ENTITLEMENTS;
  const requirements = buildRequirements(o.identifier, o.key.subjectCN);
  const entBlob = buildEntitlementsBlob(entXml);
  const derBlob = isExec && o.entitlementsXml ? buildDerEntitlementsBlob(o.entitlementsXml) : null;

  let execSegFlags = 0n;
  if (isExec) execSegFlags |= BigInt(CS_EXECSEG_MAIN_BINARY);
  if (isExec && /<key>get-task-allow<\/key>\s*<true\/>/.test(entXml)) execSegFlags |= BigInt(CS_EXECSEG_ALLOW_UNSIGNED);
  const text = a.segment('__TEXT');
  const execSegLimit = text ? text.vmsize : 0n;

  const build = (prepared: Buffer) => {
    const pa = new ArchO(prepared);
    const code = prepared.subarray(0, pa.codeLimit);
    const special = (kind: 'sha1' | 'sha256') => {
      const m = new Map<number, Buffer>();
      if (o.infoPlist) m.set(CSSLOT_INFOSLOT, hash(kind, o.infoPlist));
      m.set(CSSLOT_REQUIREMENTS, hash(kind, requirements));
      if (o.codeResources) m.set(CSSLOT_RESOURCEDIR, hash(kind, o.codeResources));
      m.set(CSSLOT_ENTITLEMENTS, hash(kind, entBlob));
      if (derBlob) m.set(CSSLOT_DER_ENTITLEMENTS, hash(kind, derBlob));
      return m;
    };
    const common = { code, identifier: o.identifier, teamId: o.key.teamId, execSegBase: 0n, execSegLimit, execSegFlags, isExecutable: isExec };
    const cd256 = buildCodeDirectory({ ...common, kind: 'sha256', special: special('sha256') });
    const cd1 = o.hashMode === 'dual' ? buildCodeDirectory({ ...common, kind: 'sha1', special: special('sha1') }) : null;
    const primary = cd1 ?? cd256;
    const truncated = cd1
      ? [hash('sha1', cd1), hash('sha256', cd256).subarray(0, 20)]
      : [hash('sha256', cd256).subarray(0, 20)];
    const cms = buildCodeSignCms(
      { certDer: o.key.certDer, privateKey: o.key.privateKey, chainDer: o.key.chainDer },
      { primaryCd: primary, cdHashesPlist: cdHashesPlist(truncated), cdHashes2: [hash('sha256', cd256)], signingTime: o.signingTime },
    );
    const blobs = [{ slot: CSSLOT_CODEDIRECTORY, data: primary }, { slot: CSSLOT_REQUIREMENTS, data: requirements }, { slot: CSSLOT_ENTITLEMENTS, data: entBlob }];
    if (derBlob) blobs.push({ slot: CSSLOT_DER_ENTITLEMENTS, data: derBlob });
    if (cd1) blobs.push({ slot: CSSLOT_ALTERNATE_CODEDIRECTORIES, data: cd256 });
    blobs.push({ slot: CSSLOT_SIGNATURESLOT, data: wrapCms(cms) });
    return buildSuperBlob(blobs);
  };

  const place = (prepared: Buffer, sig: Buffer) => {
    const pa = new ArchO(prepared);
    const out = Buffer.from(prepared);
    out.fill(0, pa.codeLimit);
    sig.copy(out, pa.codeLimit);
    return out;
  };

  // Reuse existing signature space when it is large enough (keeps the header unchanged).
  if (a.codeSignature) {
    const sig = build(slice);
    if (sig.length <= a.codeSignature.datasize && a.codeSignature.dataoff + a.codeSignature.datasize <= slice.length) return place(slice, sig);
  }
  const prepared = prepareSignatureSpace(slice, signatureAllocation(a.codeLimit));
  const sig = build(prepared);
  const space = new ArchO(prepared).codeSignature!.datasize;
  if (sig.length > space) throw new Error(`Signature (${sig.length} bytes) does not fit in the reserved space (${space} bytes)`);
  return place(prepared, sig);
}

export function signMachO(file: Buffer, o: MachOSignOptions): Buffer {
  const layout = readMachOLayout(file);
  const slices = layout.slices.map((s) => file.subarray(s.offset, s.offset + s.size));
  const signed = slices.map((s) => signSlice(s, o));
  return replaceSlices(file, signed);
}

// ---------------------------------------------------------------- CodeResources

export function listFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, rel: string) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      const full = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) throw new Error(`Symbolic links are not supported inside app bundles: ${r}`);
      if (ent.isDirectory()) walk(full, r);
      else if (ent.isFile()) out.push(r);
    }
  };
  walk(root, '');
  return out.sort((x, y) => Buffer.compare(Buffer.from(x), Buffer.from(y)));
}

function fileHashes(file: string): { sha1: Buffer; sha256: Buffer } {
  const data = fs.readFileSync(file);
  return { sha1: hash('sha1', data), sha256: hash('sha256', data) };
}

const real = (n: number) => new PlistReal(n);

/** CodeResources in the layout zsign produces (which follows Apple's iOS resource rules). */
export function generateCodeResources(bundleDir: string, executable: string): Buffer {
  const files: PlistDict = {};
  const files2: PlistDict = {};
  for (const key of listFiles(bundleDir)) {
    if (key === '_CodeSignature/CodeResources' || key === executable) continue;
    const { sha1, sha256 } = fileHashes(path.join(bundleDir, key));
    const isLproj = key.includes('.lproj/');
    const omit1 = key.endsWith('.lproj/locversion.plist');
    const omit2 = omit1 || key.endsWith('.DS_Store') || key === 'Info.plist' || key === 'PkgInfo';
    if (!omit1) files[key] = isLproj ? { hash: sha1, optional: true } : sha1;
    if (!omit2) files2[key] = isLproj ? { hash: sha1, hash2: sha256, optional: true } : { hash: sha1, hash2: sha256 };
  }
  // File lists sorted by byte order; rule dictionaries keep zsign's insertion order.
  const doc: PlistDict = {
    files: sortedDict(files),
    files2: sortedDict(files2),
    rules: {
      '^.*': true,
      '^.*\\.lproj/': { optional: true, weight: real(1000) },
      '^.*\\.lproj/locversion.plist$': { omit: true, weight: real(1100) },
      '^Base\\.lproj/': { weight: real(1010) },
      '^version.plist$': true,
    },
    rules2: {
      '^.*': true,
      '.*\\.dSYM($|/)': { weight: real(11) },
      '^(.*/)?\\.DS_Store$': { omit: true, weight: real(2000) },
      '^.*\\.lproj/': { optional: true, weight: real(1000) },
      '^.*\\.lproj/locversion.plist$': { omit: true, weight: real(1100) },
      '^Base\\.lproj/': { weight: real(1010) },
      '^Info\\.plist$': { omit: true, weight: real(20) },
      '^PkgInfo$': { omit: true, weight: real(20) },
      '^embedded\\.provisionprofile$': { weight: real(20) },
      '^version\\.plist$': { weight: real(20) },
    },
  };
  return Buffer.from(buildXmlPlist(doc), 'utf8');
}

// ---------------------------------------------------------------- Entitlements

export interface EntitlementDecision {
  bundleId: string;
  changes: string[];
}

/** Profile entitlements for one bundle: wildcard application-identifier resolved, optional removals. */
export function entitlementsFor(profile: ProvisioningProfile, bundleId: string, opts: { resolveWildcard: boolean; remove: string[] }): { xml: string; changes: string[] } {
  const ent: PlistDict = structuredClone(profile.entitlements) as PlistDict;
  const changes: string[] = [];
  const appId = ent['application-identifier'];
  if (opts.resolveWildcard && typeof appId === 'string' && appId.endsWith('*')) {
    const resolved = `${profile.teamId}.${bundleId}`;
    ent['application-identifier'] = resolved;
    changes.push(`application-identifier "${appId}" resolved to "${resolved}"`);
  }
  for (const key of opts.remove) {
    if (key in ent) {
      delete ent[key];
      changes.push(`removed ${key} (requested)`);
    }
  }
  return { xml: buildXmlPlist(ent as PlistValue), changes };
}

// ---------------------------------------------------------------- Bundles

export interface BundleInfo {
  dir: string; // absolute
  rel: string; // relative to the app root, "" for the root
  bundleId: string;
  executable: string;
  isRoot: boolean;
}

const BUNDLE_EXT = /\.(app|appex|framework|xctest)$/;

export function readBundleInfo(dir: string, rel: string): BundleInfo | null {
  const infoPath = path.join(dir, 'Info.plist');
  if (!fs.existsSync(infoPath)) return null;
  const info = parsePlistDict(fs.readFileSync(infoPath));
  const bundleId = typeof info.CFBundleIdentifier === 'string' ? info.CFBundleIdentifier : '';
  const executable = typeof info.CFBundleExecutable === 'string' ? info.CFBundleExecutable : '';
  if (!bundleId || !executable) return null;
  return { dir, rel, bundleId, executable, isRoot: rel === '' };
}

export function findNestedBundles(appDir: string): { bundles: BundleInfo[]; skipped: string[] } {
  const found: string[] = [];
  const walk = (dir: string, rel: string) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (BUNDLE_EXT.test(ent.name)) found.push(r);
      walk(path.join(dir, ent.name), r);
    }
  };
  walk(appDir, '');
  // Deeper bundles first, so a parent's seal covers already-signed children.
  found.sort((a, b) => b.split('/').length - a.split('/').length);
  const bundles: BundleInfo[] = [];
  const skipped: string[] = [];
  for (const rel of found) {
    const info = readBundleInfo(path.join(appDir, rel), rel);
    if (info) bundles.push(info);
    else skipped.push(rel);
  }
  return { bundles, skipped };
}

export interface SignAsset {
  profile: ProvisioningProfile;
}

export interface BundleSignOptions {
  key: SignerKey;
  /** First entry is the main profile; others are used for bundles whose ID they match exactly. */
  profiles: ProvisioningProfile[];
  hashMode?: HashMode | 'auto';
  resolveWildcardAppId?: boolean;
  removeEntitlements?: string[];
  signingTime?: Date;
  onProgress?: (done: number, total: number, label: string) => void;
  shouldCancel?: () => boolean;
}

export interface BundleSignReport {
  signedBinaries: string[];
  bundles: { path: string; bundleId: string; profile: string | null; entitlementChanges: string[] }[];
  warnings: string[];
  hashMode: HashMode;
}

function isMachOFile(file: string): boolean {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(4);
    return fs.readSync(fd, head, 0, 4, 0) === 4 && isMachOMagic(head);
  } finally {
    fs.closeSync(fd);
  }
}

function minOsOf(appDir: string, exe: string): string | null {
  const info = parsePlistDict(fs.readFileSync(path.join(appDir, 'Info.plist')));
  if (typeof info.MinimumOSVersion === 'string') return info.MinimumOSVersion;
  try {
    return parseSlices(fs.readFileSync(path.join(appDir, exe)))[0].minOS;
  } catch (e) {
    log.warn('the minimum OS version could not be read from the main binary', { exe, err: errInfo(e).message });
    return null;
  }
}

export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((x) => parseInt(x, 10) || 0);
  const pb = b.split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

export class CancelledError extends Error {
  constructor() {
    super('Cancelled');
  }
}

/** Signs an extracted .app directory in place: nested code first, then the app itself. */
export function signBundle(appDir: string, o: BundleSignOptions): BundleSignReport {
  const root = readBundleInfo(appDir, '');
  if (!root) throw new Error('The app has no Info.plist with CFBundleIdentifier and CFBundleExecutable');
  if (!o.profiles.length) throw new Error('A provisioning profile is required');
  const main = o.profiles[0];
  const warnings: string[] = [];

  let hashMode: HashMode = 'sha256';
  if (o.hashMode === 'dual' || o.hashMode === 'sha256') hashMode = o.hashMode;
  else {
    const minOs = minOsOf(appDir, root.executable);
    if (!minOs) warnings.push('Minimum iOS version unknown; using a SHA-256 code directory only');
    else if (compareVersions(minOs, '11.0') < 0) hashMode = 'dual';
  }

  const { bundles, skipped } = findNestedBundles(appDir);
  for (const s of skipped) warnings.push(`Skipped ${s}: no Info.plist with a bundle identifier and executable`);
  const bundleExecutables = new Set([root, ...bundles].map((b) => (b.rel ? `${b.rel}/${b.executable}` : b.executable)));

  const allFiles = listFiles(appDir);
  const loose = allFiles.filter((f) => !f.includes('.dSYM/') && !f.includes('_WatchKitStub') && !bundleExecutables.has(f) && isMachOFile(path.join(appDir, f)));
  const total = loose.length + bundles.length + 1;
  let done = 0;
  const report: BundleSignReport = { signedBinaries: [], bundles: [], warnings, hashMode };
  const step = (label: string) => {
    if (o.shouldCancel?.()) throw new CancelledError();
    o.onProgress?.(done, total, label);
  };

  // Main profile is embedded before any seal is computed.
  fs.writeFileSync(path.join(appDir, 'embedded.mobileprovision'), main.raw);

  // 1. Loose Mach-O files (dylibs, helper executables) with identifiers from their file names.
  for (const rel of loose) {
    step(rel);
    const file = path.join(appDir, rel);
    const data = fs.readFileSync(file);
    let identifier = path.basename(rel);
    const slices = parseSlices(data);
    const embedded = slices.find((s) => s.infoPlist)?.infoPlist;
    let infoPlist: Buffer | null = null;
    if (embedded) {
      infoPlist = embedded;
      try {
        const d = parsePlistDict(embedded);
        if (typeof d.CFBundleIdentifier === 'string' && d.CFBundleIdentifier) identifier = d.CFBundleIdentifier;
      } catch (e) {
        log.warn('the Info.plist embedded in the binary could not be parsed; the signing identifier falls back to the file name', { file: rel, err: errInfo(e).message });
      }
    }
    const isExec = slices.some((s) => s.isExecutable);
    const ent = isExec ? entitlementsFor(main, root.bundleId, { resolveWildcard: o.resolveWildcardAppId ?? true, remove: o.removeEntitlements ?? [] }) : null;
    fs.writeFileSync(file, signMachO(data, { key: o.key, identifier, infoPlist, codeResources: null, entitlementsXml: ent?.xml ?? null, hashMode, signingTime: o.signingTime }));
    report.signedBinaries.push(rel);
    done++;
  }

  // 2. Bundles, deepest first, then the app.
  for (const b of [...bundles, root]) {
    step(b.rel || root.executable);
    const exePath = path.join(b.dir, b.executable);
    if (!fs.existsSync(exePath)) throw new Error(`Bundle ${b.rel || '(app)'} declares executable ${b.executable}, which is missing`);
    const exeData = fs.readFileSync(exePath);
    const isExec = parseSlices(exeData).some((s) => s.isExecutable);

    let profile: ProvisioningProfile | null = null;
    if (b.isRoot) profile = main;
    else if (isExec) {
      profile = o.profiles.find((p) => p.bundlePattern === b.bundleId) ?? o.profiles.find((p) => bundleIdMatches(p.bundlePattern, b.bundleId)) ?? null;
      if (profile) fs.writeFileSync(path.join(b.dir, 'embedded.mobileprovision'), profile.raw);
      else {
        warnings.push(
          `${b.rel} (${b.bundleId}) is not covered by any selected profile (main profile App ID: ${main.applicationIdentifier}); ` +
          'it was signed with the main profile entitlements and may not launch',
        );
      }
    }
    let entXml: string | null = null;
    let changes: string[] = [];
    if (isExec) {
      const e = entitlementsFor(profile ?? main, b.bundleId, { resolveWildcard: o.resolveWildcardAppId ?? true, remove: o.removeEntitlements ?? [] });
      entXml = e.xml;
      changes = e.changes;
    }

    fs.mkdirSync(path.join(b.dir, '_CodeSignature'), { recursive: true });
    const codeResources = generateCodeResources(b.dir, b.executable);
    fs.writeFileSync(path.join(b.dir, '_CodeSignature', 'CodeResources'), codeResources);
    const infoPlist = fs.readFileSync(path.join(b.dir, 'Info.plist'));
    fs.writeFileSync(exePath, signMachO(exeData, { key: o.key, identifier: b.bundleId, infoPlist, codeResources, entitlementsXml: entXml, hashMode, signingTime: o.signingTime }));
    report.signedBinaries.push(b.rel ? `${b.rel}/${b.executable}` : b.executable);
    report.bundles.push({ path: b.rel || '.', bundleId: b.bundleId, profile: profile ? `${profile.name} (${profile.uuid})` : null, entitlementChanges: changes });
    done++;
  }
  o.onProgress?.(total, total, 'done');
  return report;
}

export function isBundleDir(name: string) {
  return BUNDLE_EXT.test(name);
}

export function profileEntitlementsDict(p: ProvisioningProfile): PlistDict {
  return isDict(p.entitlements) ? p.entitlements : {};
}
