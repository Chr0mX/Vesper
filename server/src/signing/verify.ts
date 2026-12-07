import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ArchO, readMachOLayout, isMachOMagic } from './macho.js';
import {
  hash, parseSuperBlob, CS_HASHTYPE_SHA1, CS_HASHTYPE_SHA256, CSSLOT_DER_ENTITLEMENTS, CSSLOT_ENTITLEMENTS,
  CSSLOT_INFOSLOT, CSSLOT_REQUIREMENTS, CSSLOT_RESOURCEDIR, type ParsedCodeDirectory,
} from './codesign.js';
import { body, children, oidToString, raw, readTlv } from '../util/der.js';
import { isDict, parsePlistDict, type PlistDict } from '../util/plist.js';
import { findNestedBundles, listFiles, readBundleInfo } from './signer.js';
import { parseProfile, bundleIdMatches, type ProvisioningProfile } from './profile.js';
import { errInfo, logger } from '../diag.js';

const log = logger('signing');

export interface SliceReport {
  arch: string;
  identifier: string;
  teamId: string | null;
  cdHashes: string[];
  signerCN: string | null;
  signerSha1: string | null;
  entitlementsXml: string | null;
}

export interface MachOReport {
  ok: boolean;
  errors: string[];
  slices: SliceReport[];
}

const OID_SHA256 = '2.16.840.1.101.3.4.2.1';
const OID_SHA1 = '1.3.14.3.2.26';
const OID_MESSAGE_DIGEST = '1.2.840.113549.1.9.4';
const OID_APPLE_CDHASHES = '1.2.840.113635.100.9.1';

interface CmsCheck {
  errors: string[];
  signerCert: crypto.X509Certificate | null;
}

/** Verifies a detached CMS signature over `content` and the Apple cdhashes attribute. */
export function verifyCodeSignCms(cms: Buffer, content: Buffer, truncatedCdHashes: Buffer[]): CmsCheck {
  const errors: string[] = [];
  try {
    const ci = readTlv(cms, 0);
    const [ctype, explicit] = children(cms, ci);
    if (oidToString(body(cms, ctype)) !== '1.2.840.113549.1.7.2') return { errors: ['CMS is not SignedData'], signerCert: null };
    const sd = children(cms, explicit)[0];
    const kids = children(cms, sd);
    const certsTlv = kids.find((k) => k.tag === 0xa0);
    const signerInfos = kids[kids.length - 1];
    const certs = certsTlv ? children(cms, certsTlv).map((c) => new crypto.X509Certificate(raw(cms, c))) : [];
    const si = children(cms, signerInfos)[0];
    if (!si) return { errors: ['CMS has no signer'], signerCert: null };
    const siKids = children(cms, si);
    const sid = siKids[1];
    const [, serial] = children(cms, sid);
    const serialHex = body(cms, serial).toString('hex').replace(/^0+/, '').toUpperCase();
    const digestAlg = oidToString(body(cms, children(cms, siKids[2])[0]));
    const attrsTlv = siKids[3];
    if (attrsTlv.tag !== 0xa0) return { errors: ['CMS signer has no signed attributes'], signerCert: null };
    const sigTlv = siKids[5];
    const signerCert = certs.find((c) => c.serialNumber.replace(/^0+/, '').toUpperCase() === serialHex) ?? null;
    if (!signerCert) errors.push('Signing certificate is not embedded in the signature');

    const alg = digestAlg === OID_SHA256 ? 'sha256' : digestAlg === OID_SHA1 ? 'sha1' : null;
    if (!alg) errors.push(`Unsupported CMS digest algorithm ${digestAlg}`);
    let messageDigest: Buffer | null = null;
    let cdhashesPlist: Buffer | null = null;
    for (const a of children(cms, attrsTlv)) {
      const [t, vals] = children(cms, a);
      const type = oidToString(body(cms, t));
      const first = children(cms, vals)[0];
      if (type === OID_MESSAGE_DIGEST) messageDigest = Buffer.from(body(cms, first));
      if (type === OID_APPLE_CDHASHES) cdhashesPlist = Buffer.from(body(cms, first));
    }
    if (alg && messageDigest && !crypto.createHash(alg).update(content).digest().equals(messageDigest)) errors.push('CMS message digest does not match the code directory');
    if (!messageDigest) errors.push('CMS has no message digest attribute');
    if (cdhashesPlist) {
      const plist = parsePlistDict(cdhashesPlist);
      const listed = Array.isArray(plist.cdhashes) ? plist.cdhashes.filter(Buffer.isBuffer) : [];
      for (const h of truncatedCdHashes) if (!listed.some((l) => l.equals(h))) errors.push(`cdhash ${h.toString('hex')} is not listed in the CMS cdhashes attribute`);
    } else errors.push('CMS has no Apple cdhashes attribute');

    if (signerCert && alg) {
      const signedAttrs = Buffer.from(raw(cms, attrsTlv));
      signedAttrs[0] = 0x31;
      const ok = crypto.verify(alg, signedAttrs, signerCert.publicKey, Buffer.from(body(cms, sigTlv)));
      if (!ok) errors.push('CMS signature does not verify with the embedded signing certificate');
    }
    return { errors, signerCert };
  } catch (e) {
    log.warn('verify: the CMS signature could not be parsed', { err: errInfo(e) });
    return { errors: [`CMS could not be parsed: ${(e as Error).message}`], signerCert: null };
  }
}

function cdHash(cd: ParsedCodeDirectory): Buffer {
  return hash(cd.hashType === CS_HASHTYPE_SHA1 ? 'sha1' : 'sha256', cd.raw);
}

export interface MachOExpectations {
  infoPlist?: Buffer | null;
  codeResources?: Buffer | null;
  identifier?: string;
}

export function verifyMachO(file: Buffer, expect: MachOExpectations = {}): MachOReport {
  const errors: string[] = [];
  const slices: SliceReport[] = [];
  let layout;
  try {
    layout = readMachOLayout(file);
  } catch (e) {
    log.warn('verify: the Mach-O layout could not be read', { file: Buffer.isBuffer(file) ? '(buffer)' : String(file).split(/[\\/]/).slice(-3).join('/'), err: errInfo(e) });
    return { ok: false, errors: [(e as Error).message], slices };
  }
  for (const s of layout.slices) {
    const a = new ArchO(file.subarray(s.offset, s.offset + s.size));
    const pfx = `[${a.arch}] `;
    if (!a.codeSignature) {
      errors.push(`${pfx}not signed`);
      continue;
    }
    const { dataoff, datasize } = a.codeSignature;
    if (dataoff + datasize > a.buf.length) {
      errors.push(`${pfx}signature runs past the end of the slice`);
      continue;
    }
    let sig;
    try {
      sig = parseSuperBlob(a.buf.subarray(dataoff, dataoff + datasize));
    } catch (e) {
      log.warn('verify: the code signature blob is malformed', { where: pfx.trim(), err: errInfo(e).message });
      errors.push(`${pfx}${(e as Error).message}`);
      continue;
    }
    if (!sig.codeDirectories.length) {
      errors.push(`${pfx}no code directory`);
      continue;
    }
    for (const cd of sig.codeDirectories) {
      const kind = cd.hashType === CS_HASHTYPE_SHA256 ? 'sha256' : cd.hashType === CS_HASHTYPE_SHA1 ? 'sha1' : null;
      if (!kind) {
        errors.push(`${pfx}unsupported hash type ${cd.hashType}`);
        continue;
      }
      if (cd.codeLimit !== dataoff) errors.push(`${pfx}codeLimit ${cd.codeLimit} != signature offset ${dataoff}`);
      const expectedSlots = Math.ceil(cd.codeLimit / cd.pageSize);
      if (cd.nCodeSlots !== expectedSlots) errors.push(`${pfx}${cd.nCodeSlots} code slots, expected ${expectedSlots}`);
      let bad = 0;
      for (let i = 0; i < cd.nCodeSlots; i++) {
        const page = a.buf.subarray(i * cd.pageSize, Math.min((i + 1) * cd.pageSize, cd.codeLimit));
        if (!hash(kind, page).equals(cd.codeHash(i))) bad++;
      }
      if (bad) errors.push(`${pfx}${bad} code page hash(es) (${kind}) do not match`);
      const checkSlot = (slot: number, data: Buffer | null | undefined, label: string) => {
        const h = cd.special(slot);
        const zero = !h || h.every((x) => x === 0);
        if (data == null) return;
        if (zero) errors.push(`${pfx}${label} is not bound by the ${kind} code directory`);
        else if (!hash(kind, data).equals(h!)) errors.push(`${pfx}${label} hash (${kind}) does not match`);
      };
      checkSlot(CSSLOT_REQUIREMENTS, sig.requirements, 'requirements');
      checkSlot(CSSLOT_ENTITLEMENTS, sig.blobs.get(CSSLOT_ENTITLEMENTS), 'entitlements');
      checkSlot(CSSLOT_DER_ENTITLEMENTS, sig.derEntitlements, 'DER entitlements');
      if (expect.infoPlist !== undefined) checkSlot(CSSLOT_INFOSLOT, expect.infoPlist, 'Info.plist');
      if (expect.codeResources !== undefined) checkSlot(CSSLOT_RESOURCEDIR, expect.codeResources, 'CodeResources');
      if (expect.identifier && cd.identifier !== expect.identifier) errors.push(`${pfx}identifier "${cd.identifier}" != "${expect.identifier}"`);
    }
    const primary = sig.codeDirectories[0];
    const truncated = sig.codeDirectories.map((cd) => cdHash(cd).subarray(0, 20));
    let signerCN: string | null = null;
    let signerSha1: string | null = null;
    if (!sig.cms) errors.push(`${pfx}no CMS signature (ad-hoc signed)`);
    else {
      const c = verifyCodeSignCms(sig.cms, primary.raw, truncated);
      for (const e of c.errors) errors.push(pfx + e);
      if (c.signerCert) {
        signerCN = /CN=([^\n]+)/.exec(c.signerCert.subject)?.[1] ?? null;
        signerSha1 = c.signerCert.fingerprint.replace(/:/g, '');
      }
    }
    slices.push({
      arch: a.arch,
      identifier: primary.identifier,
      teamId: primary.teamId,
      cdHashes: sig.codeDirectories.map((cd) => cdHash(cd).toString('hex')),
      signerCN,
      signerSha1,
      entitlementsXml: sig.entitlementsXml,
    });
  }
  return { ok: errors.length === 0, errors, slices };
}

// ---------------------------------------------------------------- entitlements vs profile

function valueAllowed(signed: unknown, allowed: unknown): boolean {
  if (typeof allowed === 'string' && typeof signed === 'string') {
    if (allowed === '*') return true;
    if (allowed.endsWith('*')) return signed.startsWith(allowed.slice(0, -1));
    return signed === allowed;
  }
  if (Array.isArray(signed)) {
    const list = Array.isArray(allowed) ? allowed : [allowed];
    return signed.every((v) => list.some((a) => valueAllowed(v, a)));
  }
  if (Array.isArray(allowed)) return allowed.some((a) => valueAllowed(signed, a));
  if (typeof signed === 'boolean') return signed === false || allowed === true;
  return JSON.stringify(signed) === JSON.stringify(allowed);
}

/** Lists signed entitlements the profile does not grant. */
export function entitlementProblems(signedXml: string, profile: ProvisioningProfile): string[] {
  const problems: string[] = [];
  let signed: PlistDict;
  try {
    signed = parsePlistDict(signedXml);
  } catch (e) {
    log.warn('verify: the embedded entitlements are not a valid plist', { err: errInfo(e).message });
    return ['the embedded entitlements are not a valid plist'];
  }
  for (const [k, v] of Object.entries(signed)) {
    if (!(k in profile.entitlements)) problems.push(`entitlement ${k} is not granted by the profile`);
    else if (!valueAllowed(v, profile.entitlements[k])) problems.push(`entitlement ${k} has a value the profile does not allow`);
  }
  return problems;
}

// ---------------------------------------------------------------- bundles

export interface BundleVerifyReport {
  ok: boolean;
  errors: string[];
  warnings: string[];
  checkedBinaries: number;
  checkedBundles: number;
  signerSha1: string | null;
}

function isMachOPath(file: string): boolean {
  const fd = fs.openSync(file, 'r');
  try {
    const b = Buffer.alloc(4);
    return fs.readSync(fd, b, 0, 4, 0) === 4 && isMachOMagic(b);
  } finally {
    fs.closeSync(fd);
  }
}

function checkCodeResources(dir: string, executable: string, cr: Buffer, errors: string[], label: string) {
  let doc: PlistDict;
  try {
    doc = parsePlistDict(cr);
  } catch (e) {
    log.warn('verify: CodeResources is not a valid plist', { label, err: errInfo(e).message });
    errors.push(`${label}: CodeResources is not a valid plist`);
    return;
  }
  const files2 = isDict(doc.files2) ? doc.files2 : {};
  const sealed = new Set(Object.keys(files2));
  for (const [key, entry] of Object.entries(files2)) {
    const full = path.join(dir, key);
    const optional = isDict(entry) && entry.optional === true;
    if (!fs.existsSync(full)) {
      if (!optional) errors.push(`${label}: sealed file ${key} is missing`);
      continue;
    }
    if (isDict(entry) && Buffer.isBuffer(entry.hash2)) {
      if (!hash('sha256', fs.readFileSync(full)).equals(entry.hash2)) errors.push(`${label}: ${key} was modified after signing`);
    } else if (isDict(entry) && typeof entry.symlink === 'string') {
      // symlinks are rejected earlier
    } else errors.push(`${label}: ${key} has no SHA-256 seal`);
  }
  for (const key of listFiles(dir)) {
    if (key === executable || key === '_CodeSignature/CodeResources' || key === 'Info.plist' || key === 'PkgInfo') continue;
    if (key.endsWith('.DS_Store') || key.endsWith('.lproj/locversion.plist')) continue;
    if (!sealed.has(key)) errors.push(`${label}: ${key} is not sealed`);
  }
}

/** Full re-verification of a signed .app directory. */
export function verifyBundle(appDir: string): BundleVerifyReport {
  const errors: string[] = [];
  const warnings: string[] = [];
  const root = readBundleInfo(appDir, '');
  if (!root) return { ok: false, errors: ['App has no valid Info.plist'], warnings, checkedBinaries: 0, checkedBundles: 0, signerSha1: null };
  const { bundles } = findNestedBundles(appDir);
  const all = [...bundles, root];
  const exes = new Set(all.map((b) => (b.rel ? `${b.rel}/${b.executable}` : b.executable)));
  let checkedBinaries = 0;
  let signerSha1: string | null = null;

  for (const b of all) {
    const label = b.rel || 'app';
    const crPath = path.join(b.dir, '_CodeSignature', 'CodeResources');
    const cr = fs.existsSync(crPath) ? fs.readFileSync(crPath) : null;
    if (!cr) errors.push(`${label}: _CodeSignature/CodeResources is missing`);
    else checkCodeResources(b.dir, b.executable, cr, errors, label);
    const exe = path.join(b.dir, b.executable);
    if (!fs.existsSync(exe)) {
      errors.push(`${label}: executable ${b.executable} is missing`);
      continue;
    }
    const r = verifyMachO(fs.readFileSync(exe), { infoPlist: fs.readFileSync(path.join(b.dir, 'Info.plist')), codeResources: cr ?? null, identifier: b.bundleId });
    checkedBinaries++;
    for (const e of r.errors) errors.push(`${label}/${b.executable}: ${e}`);
    const sha = r.slices[0]?.signerSha1 ?? null;
    if (b.isRoot) signerSha1 = sha;
    const profPath = path.join(b.dir, 'embedded.mobileprovision');
    const rootProfPath = path.join(appDir, 'embedded.mobileprovision');
    const usedProf = fs.existsSync(profPath) ? profPath : fs.existsSync(rootProfPath) ? rootProfPath : null;
    if (usedProf) {
      try {
        const prof = parseProfile(fs.readFileSync(usedProf));
        const own = usedProf === profPath;
        if (own && sha && !prof.certificateSha1s.includes(sha.toUpperCase())) errors.push(`${label}: the signing certificate is not included in embedded.mobileprovision`);
        if (own && prof.expires && prof.expires.getTime() < Date.now()) errors.push(`${label}: embedded.mobileprovision expired on ${prof.expires.toISOString()}`);
        const slice = r.slices[0];
        const isExec = !!slice?.entitlementsXml && !/<dict\/>/.test(slice.entitlementsXml);
        if (isExec) {
          if (slice.teamId && slice.teamId !== prof.teamId) errors.push(`${label}: signed with team ${slice.teamId}, profile belongs to team ${prof.teamId}`);
          if (!bundleIdMatches(prof.bundlePattern, b.bundleId)) {
            (own || b.isRoot ? errors : warnings).push(`${label}: bundle ID ${b.bundleId} is not covered by the profile's App ID ${prof.applicationIdentifier}`);
          }
          for (const p of entitlementProblems(slice.entitlementsXml!, prof)) (own || b.isRoot ? errors : warnings).push(`${label}: ${p}`);
        }
      } catch (e) {
        log.warn('verify: embedded.mobileprovision cannot be read', { label, err: errInfo(e) });
        errors.push(`${label}: embedded.mobileprovision cannot be read (${(e as Error).message})`);
      }
    } else errors.push('app: embedded.mobileprovision is missing');
  }

  for (const rel of listFiles(appDir)) {
    if (exes.has(rel) || rel.includes('.dSYM/') || rel.includes('_WatchKitStub')) continue;
    const full = path.join(appDir, rel);
    if (!isMachOPath(full)) continue;
    const r = verifyMachO(fs.readFileSync(full));
    checkedBinaries++;
    for (const e of r.errors) errors.push(`${rel}: ${e}`);
  }
  return { ok: errors.length === 0, errors, warnings, checkedBinaries, checkedBundles: all.length, signerSha1 };
}
