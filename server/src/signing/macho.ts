/**
 * Mach-O parsing and editing for iOS binaries (little-endian, 32- and 64-bit, thin and fat).
 * Layouts follow <mach-o/loader.h> and <mach-o/fat.h>.
 */

export const MH_MAGIC = 0xfeedface;
export const MH_MAGIC_64 = 0xfeedfacf;
export const MH_CIGAM = 0xcefaedfe;
export const MH_CIGAM_64 = 0xcffaedfe;
export const FAT_MAGIC = 0xcafebabe;
export const FAT_MAGIC_64 = 0xcafebabf;

export const MH_EXECUTE = 0x2;
export const MH_DYLIB = 0x6;
export const MH_BUNDLE = 0x8;

export const LC_REQ_DYLD = 0x80000000;
export const LC_SEGMENT = 0x1;
export const LC_LOAD_DYLIB = 0xc;
export const LC_ID_DYLIB = 0xd;
export const LC_SEGMENT_64 = 0x19;
export const LC_CODE_SIGNATURE = 0x1d;
export const LC_LAZY_LOAD_DYLIB = 0x20;
export const LC_ENCRYPTION_INFO = 0x21;
export const LC_VERSION_MIN_IPHONEOS = 0x25;
export const LC_ENCRYPTION_INFO_64 = 0x2c;
export const LC_BUILD_VERSION = 0x32;
// Written as unsigned literals: `0x18 | LC_REQ_DYLD` is a negative int32 in JavaScript, which
// never equals a command read with readUInt32LE and cannot be written with writeUInt32LE.
export const LC_LOAD_WEAK_DYLIB = 0x80000018;
export const LC_RPATH = 0x8000001c;
export const LC_REEXPORT_DYLIB = 0x8000001f;
export const LC_LOAD_UPWARD_DYLIB = 0x80000023;

export const CPU_TYPE_X86 = 7;
export const CPU_TYPE_ARM = 12;
export const CPU_ARCH_ABI64 = 0x01000000;
export const CPU_ARCH_ABI64_32 = 0x02000000;
export const CPU_TYPE_ARM64 = CPU_TYPE_ARM | CPU_ARCH_ABI64;
export const CPU_TYPE_ARM64_32 = CPU_TYPE_ARM | CPU_ARCH_ABI64_32;
export const CPU_TYPE_X86_64 = CPU_TYPE_X86 | CPU_ARCH_ABI64;

const DYLIB_LOAD_CMDS = new Set([LC_LOAD_DYLIB, LC_LOAD_WEAK_DYLIB, LC_REEXPORT_DYLIB, LC_LOAD_UPWARD_DYLIB, LC_LAZY_LOAD_DYLIB]);

export function archName(cputype: number, cpusubtype: number): string {
  const sub = cpusubtype & 0x00ffffff;
  switch (cputype) {
    case CPU_TYPE_ARM64:
      return sub === 2 ? 'arm64e' : 'arm64';
    case CPU_TYPE_ARM64_32:
      return 'arm64_32';
    case CPU_TYPE_ARM:
      return ({ 6: 'armv6', 9: 'armv7', 11: 'armv7s', 12: 'armv7k', 13: 'armv8' } as Record<number, string>)[sub] ?? `arm(${sub})`;
    case CPU_TYPE_X86:
      return 'i386';
    case CPU_TYPE_X86_64:
      return 'x86_64';
    default:
      return `cpu(${cputype}:${sub})`;
  }
}

export function isMachOMagic(head: Buffer): boolean {
  if (head.length < 4) return false;
  const le = head.readUInt32LE(0);
  const be = head.readUInt32BE(0);
  return le === MH_MAGIC || le === MH_MAGIC_64 || be === MH_MAGIC || be === MH_MAGIC_64 || be === FAT_MAGIC || be === FAT_MAGIC_64;
}

function cstr(buf: Buffer, start: number, max: number): string {
  let end = start;
  const limit = Math.min(buf.length, start + max);
  while (end < limit && buf[end] !== 0) end++;
  return buf.toString('utf8', start, end);
}

export interface LoadCommand {
  cmd: number;
  offset: number; // within the slice
  size: number;
}

export interface Segment {
  name: string;
  lcOffset: number;
  vmaddr: bigint;
  vmsize: bigint;
  fileoff: bigint;
  filesize: bigint;
  sections: { name: string; offset: number; size: bigint }[];
}

export interface DylibRef {
  cmd: number;
  name: string;
  lcOffset: number;
  lcSize: number;
  weak: boolean;
}

/** One architecture slice. Holds a view into a buffer; editing methods return new buffers. */
export class ArchO {
  readonly is64: boolean;
  readonly cputype: number;
  readonly cpusubtype: number;
  readonly filetype: number;
  readonly ncmds: number;
  readonly sizeofcmds: number;
  readonly flags: number;
  readonly headerSize: number;
  readonly commands: LoadCommand[] = [];
  readonly segments: Segment[] = [];
  readonly dylibs: DylibRef[] = [];
  readonly rpaths: string[] = [];
  idDylib: string | null = null;
  codeSignature: { lcOffset: number; dataoff: number; datasize: number } | null = null;
  encryption: { lcOffset: number; cryptoff: number; cryptsize: number; cryptid: number } | null = null;
  minOS: string | null = null;
  platform: number | null = null;
  infoPlist: Buffer | null = null;

  constructor(readonly buf: Buffer) {
    if (buf.length < 28) throw new Error('Mach-O slice is too small');
    const magic = buf.readUInt32LE(0);
    if (magic === MH_CIGAM || magic === MH_CIGAM_64) throw new Error('Big-endian Mach-O is not supported');
    if (magic !== MH_MAGIC && magic !== MH_MAGIC_64) throw new Error('Not a Mach-O slice');
    this.is64 = magic === MH_MAGIC_64;
    this.cputype = buf.readInt32LE(4);
    this.cpusubtype = buf.readInt32LE(8);
    this.filetype = buf.readUInt32LE(12);
    this.ncmds = buf.readUInt32LE(16);
    this.sizeofcmds = buf.readUInt32LE(20);
    this.flags = buf.readUInt32LE(24);
    this.headerSize = this.is64 ? 32 : 28;
    if (this.ncmds > 10000 || this.headerSize + this.sizeofcmds > buf.length) throw new Error('Corrupt Mach-O header');

    let off = this.headerSize;
    const end = this.headerSize + this.sizeofcmds;
    for (let i = 0; i < this.ncmds; i++) {
      if (off + 8 > end) throw new Error('Load command runs past sizeofcmds');
      const cmd = buf.readUInt32LE(off);
      const size = buf.readUInt32LE(off + 4);
      if (size < 8 || off + size > end || size % 4 !== 0) throw new Error(`Corrupt load command at ${off}`);
      this.commands.push({ cmd, offset: off, size });
      this.parseCommand(cmd, off, size);
      off += size;
    }
  }

  private parseCommand(cmd: number, off: number, size: number) {
    const b = this.buf;
    if (cmd === LC_SEGMENT_64 || cmd === LC_SEGMENT) {
      const is64 = cmd === LC_SEGMENT_64;
      const seg: Segment = is64
        ? {
            name: cstr(b, off + 8, 16), lcOffset: off,
            vmaddr: b.readBigUInt64LE(off + 24), vmsize: b.readBigUInt64LE(off + 32),
            fileoff: b.readBigUInt64LE(off + 40), filesize: b.readBigUInt64LE(off + 48), sections: [],
          }
        : {
            name: cstr(b, off + 8, 16), lcOffset: off,
            vmaddr: BigInt(b.readUInt32LE(off + 24)), vmsize: BigInt(b.readUInt32LE(off + 28)),
            fileoff: BigInt(b.readUInt32LE(off + 32)), filesize: BigInt(b.readUInt32LE(off + 36)), sections: [],
          };
      const nsects = b.readUInt32LE(off + (is64 ? 64 : 48));
      const sectSize = is64 ? 80 : 68;
      let s = off + (is64 ? 72 : 56);
      for (let i = 0; i < nsects && s + sectSize <= off + size; i++, s += sectSize) {
        const name = cstr(b, s, 16);
        const sz = is64 ? b.readBigUInt64LE(s + 40) : BigInt(b.readUInt32LE(s + 36));
        const offset = b.readUInt32LE(s + (is64 ? 48 : 40));
        seg.sections.push({ name, offset, size: sz });
        if (seg.name === '__TEXT' && name === '__info_plist' && offset > 0 && offset + Number(sz) <= b.length) {
          this.infoPlist = Buffer.from(b.subarray(offset, offset + Number(sz)));
        }
      }
      this.segments.push(seg);
    } else if (DYLIB_LOAD_CMDS.has(cmd) || cmd === LC_ID_DYLIB) {
      const nameOff = b.readUInt32LE(off + 8);
      const name = nameOff < size ? cstr(b, off + nameOff, size - nameOff) : '';
      if (cmd === LC_ID_DYLIB) this.idDylib = name;
      else this.dylibs.push({ cmd, name, lcOffset: off, lcSize: size, weak: cmd === LC_LOAD_WEAK_DYLIB });
    } else if (cmd === LC_RPATH) {
      const pathOff = b.readUInt32LE(off + 8);
      if (pathOff < size) this.rpaths.push(cstr(b, off + pathOff, size - pathOff));
    } else if (cmd === LC_CODE_SIGNATURE) {
      this.codeSignature = { lcOffset: off, dataoff: b.readUInt32LE(off + 8), datasize: b.readUInt32LE(off + 12) };
    } else if (cmd === LC_ENCRYPTION_INFO || cmd === LC_ENCRYPTION_INFO_64) {
      this.encryption = { lcOffset: off, cryptoff: b.readUInt32LE(off + 8), cryptsize: b.readUInt32LE(off + 12), cryptid: b.readUInt32LE(off + 16) };
    } else if (cmd === LC_BUILD_VERSION) {
      this.platform = b.readUInt32LE(off + 8);
      this.minOS = versionString(b.readUInt32LE(off + 12));
    } else if (cmd === LC_VERSION_MIN_IPHONEOS) {
      this.platform = 2;
      this.minOS ??= versionString(b.readUInt32LE(off + 8));
    }
  }

  get arch(): string {
    return archName(this.cputype, this.cpusubtype);
  }

  get isExecutable(): boolean {
    return this.filetype === MH_EXECUTE;
  }

  get encrypted(): boolean {
    return !!this.encryption && this.encryption.cryptid !== 0;
  }

  segment(name: string): Segment | undefined {
    return this.segments.find((s) => s.name === name);
  }

  /** Bytes available between the end of the load commands and the first section/segment content. */
  freeLoadCommandSpace(): number {
    let first = this.buf.length;
    for (const seg of this.segments) {
      for (const s of seg.sections) if (s.offset > 0) first = Math.min(first, s.offset);
      if (seg.filesize > 0n && seg.fileoff > 0n) first = Math.min(first, Number(seg.fileoff));
    }
    if (this.codeSignature) first = Math.min(first, this.codeSignature.dataoff);
    return Math.max(0, first - (this.headerSize + this.sizeofcmds));
  }

  /** Code length that a signature covers: the signature offset, or the file aligned to 16 when unsigned. */
  get codeLimit(): number {
    if (this.codeSignature) return this.codeSignature.dataoff;
    return align(this.buf.length, 16);
  }
}

export function versionString(v: number): string {
  const major = v >>> 16;
  const minor = (v >>> 8) & 0xff;
  const patch = v & 0xff;
  return patch ? `${major}.${minor}.${patch}` : `${major}.${minor}`;
}

export function align(n: number, a: number): number {
  return Math.ceil(n / a) * a;
}

export interface FatSlice {
  cputype: number;
  cpusubtype: number;
  offset: number;
  size: number;
  align: number;
}

export interface MachOFile {
  fat: boolean;
  slices: FatSlice[];
}

/** Reads the fat header (if any) and returns slice locations. Thin files yield one slice. */
export function readMachOLayout(buf: Buffer): MachOFile {
  if (buf.length < 8) throw new Error('File too small for Mach-O');
  const be = buf.readUInt32BE(0);
  if (be === FAT_MAGIC || be === FAT_MAGIC_64) {
    const is64 = be === FAT_MAGIC_64;
    const n = buf.readUInt32BE(4);
    if (n === 0 || n > 32) throw new Error('Corrupt fat header');
    const entry = is64 ? 32 : 20;
    const slices: FatSlice[] = [];
    for (let i = 0; i < n; i++) {
      const o = 8 + i * entry;
      const s: FatSlice = is64
        ? { cputype: buf.readInt32BE(o), cpusubtype: buf.readInt32BE(o + 4), offset: Number(buf.readBigUInt64BE(o + 8)), size: Number(buf.readBigUInt64BE(o + 16)), align: buf.readUInt32BE(o + 24) }
        : { cputype: buf.readInt32BE(o), cpusubtype: buf.readInt32BE(o + 4), offset: buf.readUInt32BE(o + 8), size: buf.readUInt32BE(o + 12), align: buf.readUInt32BE(o + 16) };
      if (s.offset + s.size > buf.length) throw new Error('Fat slice runs past end of file');
      slices.push(s);
    }
    return { fat: true, slices };
  }
  const le = buf.readUInt32LE(0);
  if (le !== MH_MAGIC && le !== MH_MAGIC_64) throw new Error('Not a Mach-O file');
  return { fat: false, slices: [{ cputype: buf.readInt32LE(4), cpusubtype: buf.readInt32LE(8), offset: 0, size: buf.length, align: 0 }] };
}

export function sliceBuffers(buf: Buffer): { layout: MachOFile; slices: Buffer[] } {
  const layout = readMachOLayout(buf);
  return { layout, slices: layout.slices.map((s) => buf.subarray(s.offset, s.offset + s.size)) };
}

export function parseSlices(buf: Buffer): ArchO[] {
  return sliceBuffers(buf).slices.map((s) => new ArchO(s));
}

/** Writes a fat file (32-bit header) with every slice aligned to 2^align (at least 2^14). */
export function buildFat(slices: { buf: Buffer; cputype: number; cpusubtype: number; align?: number }[]): Buffer {
  const headerSize = 8 + slices.length * 20;
  const parts: Buffer[] = [];
  const header = Buffer.alloc(headerSize);
  header.writeUInt32BE(FAT_MAGIC, 0);
  header.writeUInt32BE(slices.length, 4);
  let offset = headerSize;
  const entries: { offset: number; pad: number }[] = [];
  for (const s of slices) {
    const a = Math.max(s.align ?? 14, 14);
    const start = align(offset, 1 << a);
    entries.push({ offset: start, pad: start - offset });
    offset = start + s.buf.length;
  }
  slices.forEach((s, i) => {
    const o = 8 + i * 20;
    header.writeInt32BE(s.cputype, o);
    header.writeInt32BE(s.cpusubtype, o + 4);
    header.writeUInt32BE(entries[i].offset, o + 8);
    header.writeUInt32BE(s.buf.length, o + 12);
    header.writeUInt32BE(Math.max(s.align ?? 14, 14), o + 16);
  });
  parts.push(header);
  slices.forEach((s, i) => {
    parts.push(Buffer.alloc(entries[i].pad), s.buf);
  });
  return Buffer.concat(parts);
}

/** Replaces slices of a (fat or thin) file. Keeps a thin file thin. */
export function replaceSlices(original: Buffer, newSlices: Buffer[]): Buffer {
  const layout = readMachOLayout(original);
  if (!layout.fat) return newSlices[0];
  return buildFat(layout.slices.map((s, i) => ({ buf: newSlices[i], cputype: s.cputype, cpusubtype: s.cpusubtype, align: s.align })));
}

// ---------------------------------------------------------------- editing

function writeHeaderCounts(buf: Buffer, ncmds: number, sizeofcmds: number) {
  buf.writeUInt32LE(ncmds, 16);
  buf.writeUInt32LE(sizeofcmds, 20);
}

/**
 * Rewrites the load command region from a list of raw commands. Fails if the new region
 * would overlap the first section (no padding left).
 */
export function rewriteLoadCommands(slice: Buffer, commands: Buffer[]): Buffer {
  const a = new ArchO(slice);
  const total = commands.reduce((n, c) => n + c.length, 0);
  const available = a.sizeofcmds + a.freeLoadCommandSpace();
  if (total > available) {
    throw new Error(`Not enough load command space (need ${total} bytes, have ${available}); the binary has too little header padding`);
  }
  const out = Buffer.from(slice);
  out.fill(0, a.headerSize, a.headerSize + Math.max(a.sizeofcmds, total));
  let off = a.headerSize;
  for (const c of commands) {
    c.copy(out, off);
    off += c.length;
  }
  writeHeaderCounts(out, commands.length, total);
  return out;
}

function rawCommands(slice: Buffer): Buffer[] {
  const a = new ArchO(slice);
  return a.commands.map((c) => Buffer.from(slice.subarray(c.offset, c.offset + c.size)));
}

export function makeDylibCommand(cmd: number, name: string, is64: boolean, timestamp = 2, current = 0, compat = 0): Buffer {
  const nameBytes = Buffer.from(`${name}\0`, 'utf8');
  const size = align(24 + nameBytes.length, is64 ? 8 : 4);
  const b = Buffer.alloc(size);
  b.writeUInt32LE(cmd, 0);
  b.writeUInt32LE(size, 4);
  b.writeUInt32LE(24, 8);
  b.writeUInt32LE(timestamp, 12);
  b.writeUInt32LE(current, 16);
  b.writeUInt32LE(compat, 20);
  nameBytes.copy(b, 24);
  return b;
}

/** Adds LC_LOAD_DYLIB / LC_LOAD_WEAK_DYLIB, or switches the kind if the path is already present. */
export function addLoadDylib(slice: Buffer, name: string, weak: boolean): Buffer {
  const a = new ArchO(slice);
  const want = weak ? LC_LOAD_WEAK_DYLIB : LC_LOAD_DYLIB;
  const cmds = rawCommands(slice);
  const existing = a.dylibs.find((d) => d.name === name);
  if (existing) {
    const idx = a.commands.findIndex((c) => c.offset === existing.lcOffset);
    cmds[idx].writeUInt32LE(want, 0);
    return rewriteLoadCommands(slice, cmds);
  }
  // Insert after the last dylib load command so the load order stays natural.
  let insertAt = cmds.length;
  for (let i = a.commands.length - 1; i >= 0; i--) {
    if (DYLIB_LOAD_CMDS.has(a.commands[i].cmd)) { insertAt = i + 1; break; }
  }
  // LC_CODE_SIGNATURE conventionally stays last; inserting before it is also fine for dyld.
  cmds.splice(insertAt, 0, makeDylibCommand(want, name, a.is64));
  return rewriteLoadCommands(slice, cmds);
}

/** Changes dependency paths (like install_name_tool -change). Returns the slice unchanged if nothing matched. */
export function changeDylibPaths(slice: Buffer, map: Map<string, string>): { buf: Buffer; changed: string[] } {
  const a = new ArchO(slice);
  const cmds = rawCommands(slice);
  const changed: string[] = [];
  a.commands.forEach((c, i) => {
    if (!DYLIB_LOAD_CMDS.has(c.cmd)) return;
    const ref = a.dylibs.find((d) => d.lcOffset === c.offset)!;
    const target = map.get(ref.name);
    if (!target) return;
    const old = cmds[i];
    cmds[i] = makeDylibCommand(c.cmd, target, a.is64, old.readUInt32LE(12), old.readUInt32LE(16), old.readUInt32LE(20));
    changed.push(`${ref.name} -> ${target}`);
  });
  return changed.length ? { buf: rewriteLoadCommands(slice, cmds), changed } : { buf: slice, changed };
}

export function setIdDylib(slice: Buffer, name: string): Buffer {
  const a = new ArchO(slice);
  if (a.idDylib === null || a.idDylib === name) return slice;
  const cmds = rawCommands(slice);
  const idx = a.commands.findIndex((c) => c.cmd === LC_ID_DYLIB);
  const old = cmds[idx];
  cmds[idx] = makeDylibCommand(LC_ID_DYLIB, name, a.is64, old.readUInt32LE(12), old.readUInt32LE(16), old.readUInt32LE(20));
  return rewriteLoadCommands(slice, cmds);
}

export function removeDylibs(slice: Buffer, names: Set<string>): Buffer {
  const a = new ArchO(slice);
  const cmds = rawCommands(slice).filter((_, i) => {
    const c = a.commands[i];
    if (!DYLIB_LOAD_CMDS.has(c.cmd)) return true;
    return !names.has(a.dylibs.find((d) => d.lcOffset === c.offset)!.name);
  });
  return cmds.length === a.commands.length ? slice : rewriteLoadCommands(slice, cmds);
}

export function addRpath(slice: Buffer, rpath: string): Buffer {
  const a = new ArchO(slice);
  if (a.rpaths.includes(rpath)) return slice;
  const bytes = Buffer.from(`${rpath}\0`, 'utf8');
  const size = align(12 + bytes.length, a.is64 ? 8 : 4);
  const c = Buffer.alloc(size);
  c.writeUInt32LE(LC_RPATH, 0);
  c.writeUInt32LE(size, 4);
  c.writeUInt32LE(12, 8);
  bytes.copy(c, 12);
  return rewriteLoadCommands(slice, [...rawCommands(slice), c]);
}

/**
 * Makes room for a code signature of `sigSize` bytes at the slice's code limit, adding
 * LC_CODE_SIGNATURE if needed and growing __LINKEDIT so the signature lies inside it.
 */
export function prepareSignatureSpace(slice: Buffer, sigSize: number): Buffer {
  let a = new ArchO(slice);
  const codeLimit = a.codeLimit;
  const linkedit = a.segment('__LINKEDIT');
  if (!linkedit) throw new Error('Binary has no __LINKEDIT segment; cannot add a code signature');
  const linkeditEnd = Number(linkedit.fileoff + linkedit.filesize);
  if (a.codeSignature) {
    if (linkeditEnd < a.codeSignature.dataoff) throw new Error('Existing signature lies outside __LINKEDIT');
  } else if (linkeditEnd < a.buf.length) {
    throw new Error('__LINKEDIT does not end the file; cannot place a code signature safely');
  }

  let out: Buffer;
  if (!a.codeSignature) {
    const lc = Buffer.alloc(16);
    lc.writeUInt32LE(LC_CODE_SIGNATURE, 0);
    lc.writeUInt32LE(16, 4);
    lc.writeUInt32LE(codeLimit, 8);
    lc.writeUInt32LE(sigSize, 12);
    out = rewriteLoadCommands(slice, [...rawCommands(slice), lc]);
  } else {
    out = Buffer.from(slice);
    out.writeUInt32LE(sigSize, a.codeSignature.lcOffset + 12);
  }

  const newLength = codeLimit + sigSize;
  if (out.length !== newLength) {
    const resized = Buffer.alloc(newLength);
    out.copy(resized, 0, 0, Math.min(out.length, codeLimit));
    out = resized;
  } else {
    out.fill(0, codeLimit);
  }

  a = new ArchO(out);
  const le = a.segment('__LINKEDIT')!;
  const newFileSize = BigInt(newLength) - le.fileoff;
  const grow = newFileSize - le.filesize;
  // Same growth rule as zsign (page-aligned to 4 KiB); __LINKEDIT is the last segment.
  const newVmSize = BigInt(align(Number(le.vmsize + (grow > 0n ? grow : 0n)), 0x1000));
  if (a.is64) {
    out.writeBigUInt64LE(newVmSize > le.vmsize ? newVmSize : le.vmsize, le.lcOffset + 32);
    out.writeBigUInt64LE(newFileSize, le.lcOffset + 48);
  } else {
    out.writeUInt32LE(Number(newVmSize > le.vmsize ? newVmSize : le.vmsize), le.lcOffset + 28);
    out.writeUInt32LE(Number(newFileSize), le.lcOffset + 36);
  }
  return out;
}

/** Signature space to reserve when the existing one is missing or too small (zsign's sizing rule). */
export function signatureAllocation(codeLimit: number): number {
  return align((Math.floor(codeLimit / 4096) + 1) * (20 + 32), 4096) + 32768;
}
