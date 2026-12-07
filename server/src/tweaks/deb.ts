import zlib from 'node:zlib';
import { Decompress as ZstdDecompress } from 'fzstd';
import xzModule from 'xz-decompress';

// CommonJS package: the class is a property of the default export under Node's ESM loader.
const { XzReadableStream } = xzModule as unknown as { XzReadableStream: typeof import('xz-decompress').XzReadableStream };
import { safeRelativePath } from '../archive/zip.js';
import { errInfo, logger } from '../diag.js';

const log = logger('tweaks');

export class PackageError extends Error {}

export interface ArMember {
  name: string;
  data: Buffer;
}

export function parseAr(buf: Buffer): ArMember[] {
  if (buf.length < 8 || buf.toString('latin1', 0, 8) !== '!<arch>\n') throw new PackageError('Not a Debian package (missing ar header)');
  const out: ArMember[] = [];
  let p = 8;
  while (p + 60 <= buf.length) {
    const name = buf.toString('latin1', p, p + 16).trim().replace(/\/$/, '');
    const size = parseInt(buf.toString('latin1', p + 48, p + 58).trim(), 10);
    if (buf.toString('latin1', p + 58, p + 60) !== '`\n' || !Number.isFinite(size) || size < 0) throw new PackageError('Corrupt ar member header');
    const start = p + 60;
    if (start + size > buf.length) throw new PackageError(`ar member ${name} is truncated`);
    out.push({ name, data: buf.subarray(start, start + size) });
    p = start + size + (size & 1);
    if (out.length > 16) throw new PackageError('Too many ar members');
  }
  return out;
}

export interface TarEntry {
  path: string;
  type: 'file' | 'dir' | 'symlink' | 'hardlink' | 'other';
  mode: number;
  size: number;
  linkName: string | null;
  data: Buffer | null;
}

function octal(buf: Buffer, off: number, len: number): number {
  if (buf[off] & 0x80) {
    // base-256 (GNU) for big values
    let v = 0;
    for (let i = 1; i < len; i++) v = v * 256 + buf[off + i];
    return v;
  }
  const s = buf.toString('latin1', off, off + len).replace(/\0.*$/, '').trim();
  return s ? parseInt(s, 8) : 0;
}

function cstr(buf: Buffer, off: number, len: number): string {
  const end = buf.indexOf(0, off);
  return buf.toString('utf8', off, end >= 0 && end < off + len ? end : off + len);
}

function paxRecords(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let p = 0;
  while (p < data.length) {
    const sp = data.indexOf(0x20, p);
    if (sp < 0) break;
    const len = parseInt(data.toString('latin1', p, sp), 10);
    if (!Number.isFinite(len) || len <= 0 || p + len > data.length) break;
    const rec = data.toString('utf8', sp + 1, p + len - 1);
    const eq = rec.indexOf('=');
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    p += len;
  }
  return out;
}

export interface TarLimits {
  maxEntries: number;
  maxTotalBytes: number;
}

export function parseTar(buf: Buffer, limits: TarLimits): TarEntry[] {
  const out: TarEntry[] = [];
  let p = 0;
  let total = 0;
  let longName: string | null = null;
  let longLink: string | null = null;
  let pax: Record<string, string> = {};
  while (p + 512 <= buf.length) {
    const h = buf.subarray(p, p + 512);
    if (h.every((b) => b === 0)) break;
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : h[i];
    if (sum !== octal(h, 148, 8)) throw new PackageError('Corrupt tar header (checksum mismatch)');
    const size = octal(h, 124, 12);
    const flag = String.fromCharCode(h[156] || 0x30);
    const dataStart = p + 512;
    if (dataStart + size > buf.length) throw new PackageError('Tar member is truncated');
    const data = buf.subarray(dataStart, dataStart + size);
    p = dataStart + Math.ceil(size / 512) * 512;

    if (flag === 'L') { longName = cstr(data, 0, data.length); continue; }
    if (flag === 'K') { longLink = cstr(data, 0, data.length); continue; }
    if (flag === 'x') { pax = paxRecords(data); continue; }
    if (flag === 'g') continue;

    let name = cstr(h, 0, 100);
    const magic = h.toString('latin1', 257, 262);
    if (magic === 'ustar') {
      const prefix = cstr(h, 345, 155);
      if (prefix) name = `${prefix}/${name}`;
    }
    name = pax.path ?? longName ?? name;
    const linkName = pax.linkpath ?? longLink ?? (cstr(h, 157, 100) || null);
    longName = longLink = null;
    pax = {};

    if (out.length >= limits.maxEntries) throw new PackageError(`The package has more than ${limits.maxEntries} entries`);
    const rel = safeRelativePath(name);
    if (!rel) continue;
    const type: TarEntry['type'] = flag === '0' || flag === '7' ? 'file' : flag === '5' ? 'dir' : flag === '2' ? 'symlink' : flag === '1' ? 'hardlink' : 'other';
    if (type === 'file') {
      total += size;
      if (total > limits.maxTotalBytes) throw new PackageError(`The package expands beyond ${Math.round(limits.maxTotalBytes / 1048576)} MB`);
    }
    out.push({ path: rel, type, mode: octal(h, 100, 8), size, linkName, data: type === 'file' ? Buffer.from(data) : null });
  }
  return out;
}

async function collect(stream: ReadableStream<Uint8Array>, max: number): Promise<Buffer> {
  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      await reader.cancel();
      throw new PackageError(`Decompressed data exceeds ${Math.round(max / 1048576)} MB`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

export async function decompressMember(name: string, data: Buffer, max: number): Promise<Buffer> {
  if (name.endsWith('.tar')) return data;
  if (name.endsWith('.gz')) {
    try {
      return zlib.gunzipSync(data, { maxOutputLength: max });
    } catch (e) {
      log.warn('gzip member could not be decompressed', { member: name, inBytes: data.length, err: errInfo(e) });
      throw new PackageError(`${name}: ${(e as Error).message}`);
    }
  }
  if (name.endsWith('.xz')) {
    try {
      return await collect(new XzReadableStream(new Blob([data]).stream()) as unknown as ReadableStream<Uint8Array>, max);
    } catch (e) {
      if (e instanceof PackageError) throw e;
      log.warn('xz member could not be decompressed', { member: name, inBytes: data.length, err: errInfo(e) });
      throw new PackageError(`${name}: ${(e as Error).message}`);
    }
  }
  if (name.endsWith('.zst')) {
    const chunks: Buffer[] = [];
    let total = 0;
    let err: Error | null = null;
    const d = new ZstdDecompress((chunk) => {
      total += chunk.length;
      if (total > max) err = new PackageError(`Decompressed data exceeds ${Math.round(max / 1048576)} MB`);
      else chunks.push(Buffer.from(chunk));
    });
    try {
      for (let i = 0; i < data.length && !err; i += 1 << 16) d.push(data.subarray(i, i + (1 << 16)), i + (1 << 16) >= data.length);
    } catch (e) {
      log.warn('zstd member could not be decompressed', { member: name, inBytes: data.length, err: errInfo(e) });
      throw new PackageError(`${name}: ${(e as Error).message}`);
    }
    if (err) {
      log.warn('zstd member exceeds the size limit', { member: name, limitMB: Math.round(max / 1048576) });
      throw err;
    }
    return Buffer.concat(chunks);
  }
  if (name.endsWith('.bz2') || name.endsWith('.lzma')) throw new PackageError(`${name}: ${name.split('.').pop()} compression is not supported`);
  throw new PackageError(`Unknown package member ${name}`);
}

export interface DebControl {
  fields: Record<string, string>;
  package: string;
  name: string;
  version: string;
  architecture: string;
  maintainer: string;
  description: string;
  depends: string[];
}

export function parseControl(text: string): DebControl {
  const fields: Record<string, string> = {};
  let last: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (/^[ \t]/.test(line) && last) fields[last] += `\n${line.trim()}`;
    else {
      const i = line.indexOf(':');
      if (i <= 0) continue;
      last = line.slice(0, i).trim();
      fields[last] = line.slice(i + 1).trim();
    }
  }
  const depends = (fields.Depends ?? fields['Pre-Depends'] ?? '')
    .split(',')
    .map((d) => d.trim())
    .filter(Boolean);
  return {
    fields,
    package: fields.Package ?? '',
    name: fields.Name ?? fields.Package ?? '',
    version: fields.Version ?? '',
    architecture: fields.Architecture ?? '',
    maintainer: fields.Maintainer ?? fields.Author ?? '',
    description: fields.Description ?? '',
    depends,
  };
}

export interface ParsedDeb {
  control: DebControl;
  controlFiles: string[];
  maintainerScripts: string[];
  entries: TarEntry[];
  dataCompression: string;
}

export async function parseDeb(buf: Buffer, limits: TarLimits): Promise<ParsedDeb> {
  const members = parseAr(buf);
  const bin = members.find((m) => m.name === 'debian-binary');
  if (!bin || !bin.data.toString('latin1').startsWith('2.')) throw new PackageError('Unsupported Debian package format version');
  const ctl = members.find((m) => m.name.startsWith('control.tar'));
  const dat = members.find((m) => m.name.startsWith('data.tar'));
  if (!ctl || !dat) throw new PackageError('The package has no control or data archive');
  const ctlEntries = parseTar(await decompressMember(ctl.name, ctl.data, 16 << 20), { maxEntries: 1000, maxTotalBytes: 16 << 20 });
  const controlFile = ctlEntries.find((e) => e.path === 'control' && e.data);
  if (!controlFile) throw new PackageError('The package has no control file');
  const entries = parseTar(await decompressMember(dat.name, dat.data, limits.maxTotalBytes), limits);
  const scripts = ['preinst', 'postinst', 'prerm', 'postrm', 'extrainst_', 'triggers'];
  return {
    control: parseControl(controlFile.data!.toString('utf8')),
    controlFiles: ctlEntries.map((e) => e.path),
    maintainerScripts: ctlEntries.filter((e) => scripts.includes(e.path)).map((e) => e.path),
    entries,
    dataCompression: dat.name.replace(/^data\.tar\.?/, '') || 'none',
  };
}
