import crypto from 'node:crypto';
import { isDict, PlistReal, type PlistValue, parsePlist } from '../util/plist.js';

/** Constants from xnu osfmk/kern/cs_blobs.h */
export const CSMAGIC_REQUIREMENT = 0xfade0c00;
export const CSMAGIC_REQUIREMENTS = 0xfade0c01;
export const CSMAGIC_CODEDIRECTORY = 0xfade0c02;
export const CSMAGIC_EMBEDDED_SIGNATURE = 0xfade0cc0;
export const CSMAGIC_EMBEDDED_ENTITLEMENTS = 0xfade7171;
export const CSMAGIC_EMBEDDED_DER_ENTITLEMENTS = 0xfade7172;
export const CSMAGIC_BLOBWRAPPER = 0xfade0b01;

export const CSSLOT_CODEDIRECTORY = 0;
export const CSSLOT_INFOSLOT = 1;
export const CSSLOT_REQUIREMENTS = 2;
export const CSSLOT_RESOURCEDIR = 3;
export const CSSLOT_APPLICATION = 4;
export const CSSLOT_ENTITLEMENTS = 5;
export const CSSLOT_DER_ENTITLEMENTS = 7;
export const CSSLOT_ALTERNATE_CODEDIRECTORIES = 0x1000;
export const CSSLOT_SIGNATURESLOT = 0x10000;

export const CS_HASHTYPE_SHA1 = 1;
export const CS_HASHTYPE_SHA256 = 2;
export const CS_EXECSEG_MAIN_BINARY = 0x1;
export const CS_EXECSEG_ALLOW_UNSIGNED = 0x10;

const PAGE_SHIFT = 12;
export const PAGE_SIZE = 1 << PAGE_SHIFT;

// Requirement language opcodes (Security framework, requirement.h)
const opTrue = 1; // used by zsign as the expression form marker
const opIdent = 2;
const opAppleGenericAnchor = 15;
const opAnd = 6;
const opCertField = 11;
const opCertGeneric = 14;
const matchExists = 0;
const matchEqual = 1;
const kSecDesignatedRequirementType = 3;

const APPLE_WWDR_MARKER_OID = Buffer.from([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x63, 0x64, 0x06, 0x02, 0x01]);

export type HashKind = 'sha1' | 'sha256';
export const hash = (kind: HashKind, data: Buffer) => crypto.createHash(kind).update(data).digest();

function be32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0, 0);
  return b;
}

function paddedData(d: Buffer): Buffer {
  return Buffer.concat([be32(d.length), d, Buffer.alloc((4 - (d.length % 4)) % 4)]);
}

/**
 * Designated requirement:
 *   identifier "<id>" and anchor apple generic and certificate leaf[subject.CN] = "<cn>"
 *   and certificate 1[field.1.2.840.113635.100.6.2.1] exists
 * An empty requirement set is produced when either value is missing (ad-hoc style).
 */
export function buildRequirements(identifier: string, subjectCN: string): Buffer {
  if (!identifier || !subjectCN) return Buffer.concat([be32(CSMAGIC_REQUIREMENTS), be32(12), be32(0)]);
  const expr = Buffer.concat([
    be32(opTrue),
    be32(opAnd), be32(opIdent), paddedData(Buffer.from(identifier, 'utf8')),
    be32(opAnd), be32(opAppleGenericAnchor),
    be32(opAnd),
    be32(opCertField), be32(0), paddedData(Buffer.from('subject.CN')), be32(matchEqual), paddedData(Buffer.from(subjectCN, 'utf8')),
    be32(opCertGeneric), be32(1), paddedData(APPLE_WWDR_MARKER_OID), be32(matchExists),
  ]);
  const inner = Buffer.concat([be32(CSMAGIC_REQUIREMENT), be32(8 + expr.length), expr]);
  return Buffer.concat([be32(CSMAGIC_REQUIREMENTS), be32(20 + inner.length), be32(1), be32(kSecDesignatedRequirementType), be32(20), inner]);
}

export function buildEntitlementsBlob(xml: string): Buffer {
  const body = Buffer.from(xml, 'utf8');
  return Buffer.concat([be32(CSMAGIC_EMBEDDED_ENTITLEMENTS), be32(8 + body.length), body]);
}

// ---- DER entitlements (iOS 15+ requires them for executables) --------------------------------

function derLength(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n = Math.floor(n / 256);
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag: number, body: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
}

/** Minimal two's-complement DER INTEGER. */
export function derInteger(v: number | bigint): Buffer {
  let n = BigInt(v);
  const bytes: number[] = [];
  for (;;) {
    bytes.unshift(Number(n & 0xffn));
    n >>= 8n; // arithmetic shift keeps the sign
    const top = bytes[0] & 0x80;
    if ((n === 0n && !top) || (n === -1n && top)) break;
    if (bytes.length > 16) throw new Error('Integer entitlement value is too large');
  }
  return tlv(0x02, Buffer.from(bytes));
}

function derValue(v: PlistValue): Buffer {
  if (typeof v === 'boolean') return tlv(0x01, Buffer.from([v ? 0xff : 0x00]));
  if (typeof v === 'number' && Number.isInteger(v)) return derInteger(v);
  if (typeof v === 'bigint') return derInteger(v);
  if (typeof v === 'string') return tlv(0x0c, Buffer.from(v, 'utf8'));
  if (Array.isArray(v)) return tlv(0x30, Buffer.concat(v.map(derValue)));
  if (isDict(v)) {
    const keys = Object.keys(v).sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
    const entries = keys.map((k) => tlv(0x30, Buffer.concat([tlv(0x0c, Buffer.from(k, 'utf8')), derValue(v[k])])));
    return tlv(0xb0, Buffer.concat(entries));
  }
  const kind = v instanceof PlistReal ? 'real' : Buffer.isBuffer(v) ? 'data' : v instanceof Date ? 'date' : typeof v;
  throw new Error(`Entitlement values of type ${kind} cannot be encoded as DER entitlements`);
}

export function buildDerEntitlementsBlob(xml: string): Buffer {
  const root = parsePlist(xml);
  if (!isDict(root)) throw new Error('Entitlements must be a dictionary');
  const body = tlv(0x70, Buffer.concat([tlv(0x02, Buffer.from([0x01])), derValue(root)]));
  return Buffer.concat([be32(CSMAGIC_EMBEDDED_DER_ENTITLEMENTS), be32(8 + body.length), body]);
}

// ---- Code directory ----------------------------------------------------------------------------

export interface CodeDirectoryInput {
  kind: HashKind;
  code: Buffer; // bytes [0, codeLimit)
  identifier: string;
  teamId: string;
  execSegBase: bigint;
  execSegLimit: bigint;
  execSegFlags: bigint;
  /** Special slot hashes indexed by slot number (1..7); missing = zero. */
  special: Map<number, Buffer>;
  /** Whether slots 6 and 7 (DER entitlements) are considered; matches zsign's executable handling. */
  isExecutable: boolean;
  adhoc?: boolean;
}

export function buildCodeDirectory(input: CodeDirectoryInput): Buffer {
  const hashSize = input.kind === 'sha1' ? 20 : 32;
  const empty = Buffer.alloc(hashSize);
  const maxSlot = input.isExecutable ? 7 : 5;
  let nSpecial = maxSlot;
  while (nSpecial > 0 && !input.special.get(nSpecial)) nSpecial--;

  const codeLimit = input.code.length;
  const nCodeSlots = Math.ceil(codeLimit / PAGE_SIZE);
  const headerLen = 88; // version 0x20400 header: 44 + scatter(4) + team(4) + spare3(4) + codeLimit64(8) + execSeg(24)
  const ident = Buffer.from(`${input.identifier}\0`, 'utf8');
  const team = input.teamId ? Buffer.from(`${input.teamId}\0`, 'utf8') : Buffer.alloc(0);
  const hashOffset = headerLen + ident.length + team.length + nSpecial * hashSize;
  const length = hashOffset + nCodeSlots * hashSize;

  const h = Buffer.alloc(headerLen);
  h.writeUInt32BE(CSMAGIC_CODEDIRECTORY, 0);
  h.writeUInt32BE(length, 4);
  h.writeUInt32BE(0x20400, 8);
  h.writeUInt32BE(input.adhoc ? 0x2 : 0, 12); // flags
  h.writeUInt32BE(hashOffset, 16);
  h.writeUInt32BE(headerLen, 20); // identOffset
  h.writeUInt32BE(nSpecial, 24);
  h.writeUInt32BE(nCodeSlots, 28);
  h.writeUInt32BE(codeLimit, 32);
  h.writeUInt8(hashSize, 36);
  h.writeUInt8(input.kind === 'sha1' ? CS_HASHTYPE_SHA1 : CS_HASHTYPE_SHA256, 37);
  h.writeUInt8(0, 38); // platform
  h.writeUInt8(PAGE_SHIFT, 39);
  h.writeUInt32BE(0, 40); // spare2
  h.writeUInt32BE(0, 44); // scatterOffset
  h.writeUInt32BE(input.teamId ? headerLen + ident.length : 0, 48);
  h.writeUInt32BE(0, 52); // spare3
  h.writeBigUInt64BE(0n, 56); // codeLimit64
  h.writeBigUInt64BE(input.execSegBase, 64);
  h.writeBigUInt64BE(input.execSegLimit, 72);
  h.writeBigUInt64BE(input.execSegFlags, 80);

  const specials: Buffer[] = [];
  for (let slot = nSpecial; slot >= 1; slot--) specials.push(input.special.get(slot) ?? empty);
  const codes: Buffer[] = [];
  for (let i = 0; i < nCodeSlots; i++) {
    codes.push(hash(input.kind, input.code.subarray(i * PAGE_SIZE, Math.min(codeLimit, (i + 1) * PAGE_SIZE))));
  }
  return Buffer.concat([h, ident, team, ...specials, ...codes]);
}

export function buildSuperBlob(blobs: { slot: number; data: Buffer }[]): Buffer {
  const headerLen = 12 + blobs.length * 8;
  const header = Buffer.alloc(headerLen);
  header.writeUInt32BE(CSMAGIC_EMBEDDED_SIGNATURE, 0);
  header.writeUInt32BE(headerLen + blobs.reduce((n, b) => n + b.data.length, 0), 4);
  header.writeUInt32BE(blobs.length, 8);
  let off = headerLen;
  blobs.forEach((b, i) => {
    header.writeUInt32BE(b.slot, 12 + i * 8);
    header.writeUInt32BE(off, 16 + i * 8);
    off += b.data.length;
  });
  return Buffer.concat([header, ...blobs.map((b) => b.data)]);
}

export function wrapCms(der: Buffer): Buffer {
  return Buffer.concat([be32(CSMAGIC_BLOBWRAPPER), be32(8 + der.length), der]);
}

// ---- Parsing (for verification and inspection) -------------------------------------------------

export interface ParsedCodeDirectory {
  raw: Buffer;
  version: number;
  flags: number;
  hashType: number;
  hashSize: number;
  pageSize: number;
  nSpecialSlots: number;
  nCodeSlots: number;
  codeLimit: number;
  identifier: string;
  teamId: string | null;
  execSegFlags: bigint | null;
  special(slot: number): Buffer | null;
  codeHash(i: number): Buffer;
}

export function parseCodeDirectory(raw: Buffer): ParsedCodeDirectory {
  if (raw.readUInt32BE(0) !== CSMAGIC_CODEDIRECTORY) throw new Error('Not a code directory');
  const length = raw.readUInt32BE(4);
  const version = raw.readUInt32BE(8);
  const hashOffset = raw.readUInt32BE(16);
  const identOffset = raw.readUInt32BE(20);
  const nSpecialSlots = raw.readUInt32BE(24);
  const nCodeSlots = raw.readUInt32BE(28);
  const hashSize = raw[36];
  const cstrAt = (o: number) => {
    let e = o;
    while (e < raw.length && raw[e] !== 0) e++;
    return raw.toString('utf8', o, e);
  };
  const teamOffset = version >= 0x20200 ? raw.readUInt32BE(48) : 0;
  if (hashOffset + nCodeSlots * hashSize > length || length > raw.length) throw new Error('Corrupt code directory');
  return {
    raw: raw.subarray(0, length),
    version,
    flags: raw.readUInt32BE(12),
    hashType: raw[37],
    hashSize,
    pageSize: 1 << raw[39],
    nSpecialSlots,
    nCodeSlots,
    codeLimit: raw.readUInt32BE(32),
    identifier: cstrAt(identOffset),
    teamId: teamOffset ? cstrAt(teamOffset) : null,
    execSegFlags: version >= 0x20400 ? raw.readBigUInt64BE(80) : null,
    special: (slot) => (slot <= nSpecialSlots ? raw.subarray(hashOffset - slot * hashSize, hashOffset - (slot - 1) * hashSize) : null),
    codeHash: (i) => raw.subarray(hashOffset + i * hashSize, hashOffset + (i + 1) * hashSize),
  };
}

export interface ParsedSignature {
  blobs: Map<number, Buffer>;
  codeDirectories: ParsedCodeDirectory[];
  cms: Buffer | null;
  entitlementsXml: string | null;
  derEntitlements: Buffer | null;
  requirements: Buffer | null;
}

export function parseSuperBlob(sig: Buffer): ParsedSignature {
  if (sig.length < 12 || sig.readUInt32BE(0) !== CSMAGIC_EMBEDDED_SIGNATURE) throw new Error('No embedded signature');
  const length = sig.readUInt32BE(4);
  const count = sig.readUInt32BE(8);
  if (length > sig.length || count > 64) throw new Error('Corrupt signature superblob');
  const blobs = new Map<number, Buffer>();
  for (let i = 0; i < count; i++) {
    const slot = sig.readUInt32BE(12 + i * 8);
    const off = sig.readUInt32BE(16 + i * 8);
    const blen = sig.readUInt32BE(off + 4);
    if (off + blen > length) throw new Error('Signature blob out of range');
    blobs.set(slot, sig.subarray(off, off + blen));
  }
  const cds: ParsedCodeDirectory[] = [];
  for (const [slot, b] of blobs) {
    if (slot === CSSLOT_CODEDIRECTORY || (slot >= CSSLOT_ALTERNATE_CODEDIRECTORIES && slot < CSSLOT_ALTERNATE_CODEDIRECTORIES + 5)) cds.push(parseCodeDirectory(b));
  }
  const ent = blobs.get(CSSLOT_ENTITLEMENTS);
  const cms = blobs.get(CSSLOT_SIGNATURESLOT);
  return {
    blobs,
    codeDirectories: cds,
    cms: cms && cms.length > 8 ? cms.subarray(8) : null,
    entitlementsXml: ent ? ent.subarray(8).toString('utf8') : null,
    derEntitlements: blobs.get(CSSLOT_DER_ENTITLEMENTS) ?? null,
    requirements: blobs.get(CSSLOT_REQUIREMENTS) ?? null,
  };
}
