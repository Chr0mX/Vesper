import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import yauzl from 'yauzl';
import yazl from 'yazl';

export interface ExtractLimits {
  maxEntries: number;
  maxTotalBytes: number;
  /** Only extract entries whose path passes this filter (others are skipped). */
  filter?: (name: string) => boolean;
  shouldCancel?: () => boolean;
}

export interface ExtractResult {
  entries: number;
  bytes: number;
  skippedSymlinks: string[];
}

export class ArchiveError extends Error {}

const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;
const S_IFDIR = 0o040000;

/** Validates an archive member path and returns its safe relative form, or throws. */
export function safeRelativePath(name: string): string {
  const n = name.replace(/\\/g, '/');
  if (n.includes('\0')) throw new ArchiveError(`Archive entry name contains a NUL byte: ${JSON.stringify(name)}`);
  if (n.startsWith('/') || /^[a-zA-Z]:/.test(n)) throw new ArchiveError(`Archive entry has an absolute path: ${name}`);
  const parts = n.split('/').filter((p) => p !== '' && p !== '.');
  if (parts.some((p) => p === '..')) throw new ArchiveError(`Archive entry escapes the extraction folder: ${name}`);
  // Windows reserved characters and device names cannot be written there.
  for (const p of parts) {
    if (/[<>:"|?*\x00-\x1f]/.test(p)) throw new ArchiveError(`Archive entry name contains characters that are invalid on Windows: ${name}`);
    if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(p)) throw new ArchiveError(`Archive entry uses a reserved Windows device name: ${name}`);
  }
  return parts.join('/');
}

function openZip(file: string): Promise<yauzl.ZipFile> {
  return new Promise((resolve, reject) =>
    yauzl.open(file, { lazyEntries: true, autoClose: true, decodeStrings: true, validateEntrySizes: true, strictFileNames: false }, (err, zf) => (err ? reject(new ArchiveError(`Not a valid ZIP archive: ${err.message}`)) : resolve(zf))),
  );
}

/** Reads small files (certificate bundles, not IPAs) directly from a Buffer, never touching disk. */
export async function readZipBufferEntries(data: Buffer, opts: { maxEntries: number; maxFileBytes: number }): Promise<{ name: string; data: Buffer }[]> {
  const zf = await new Promise<yauzl.ZipFile>((resolve, reject) =>
    yauzl.fromBuffer(data, { lazyEntries: true, decodeStrings: true, validateEntrySizes: true, strictFileNames: false }, (err, z) => (err ? reject(new ArchiveError(`Not a valid ZIP archive: ${err.message}`)) : resolve(z))),
  );
  if (zf.entryCount > opts.maxEntries) {
    zf.close();
    throw new ArchiveError(`The archive has ${zf.entryCount} entries; the limit is ${opts.maxEntries}`);
  }
  const out: { name: string; data: Buffer }[] = [];
  await new Promise<void>((resolve, reject) => {
    const fail = (e: unknown) => {
      zf.close();
      reject(e instanceof Error ? e : new ArchiveError(String(e)));
    };
    zf.on('error', fail);
    zf.on('end', () => resolve());
    zf.on('entry', (e: yauzl.Entry) => {
      const mode = (e.externalFileAttributes >>> 16) & 0xffff;
      const isDir = e.fileName.endsWith('/') || (mode & S_IFMT) === S_IFDIR;
      const isSymlink = (mode & S_IFMT) === S_IFLNK;
      let name: string;
      try {
        name = safeRelativePath(e.fileName);
      } catch (err) {
        return fail(err);
      }
      if (isDir || isSymlink || !name || e.uncompressedSize > opts.maxFileBytes) return zf.readEntry();
      zf.openReadStream(e, (err, stream) => {
        if (err) return fail(err);
        const chunks: Buffer[] = [];
        let total = 0;
        stream.on('data', (c: Buffer) => {
          total += c.length;
          if (total > opts.maxFileBytes) {
            stream.destroy();
            return fail(new ArchiveError(`${name} exceeds ${opts.maxFileBytes} bytes`));
          }
          chunks.push(c);
        });
        stream.on('end', () => {
          out.push({ name, data: Buffer.concat(chunks) });
          zf.readEntry();
        });
        stream.on('error', fail);
      });
    });
    zf.readEntry();
  });
  return out;
}

export interface ZipListing {
  name: string;
  size: number;
  compressedSize: number;
  mode: number;
  isDir: boolean;
  isSymlink: boolean;
}

/** Lists entries without extracting (central directory only). */
export async function listZip(file: string, maxEntries: number): Promise<ZipListing[]> {
  const zf = await openZip(file);
  if (zf.entryCount > maxEntries) {
    zf.close();
    throw new ArchiveError(`The archive has ${zf.entryCount} entries; the limit is ${maxEntries}`);
  }
  return new Promise((resolve, reject) => {
    const out: ZipListing[] = [];
    zf.on('entry', (e: yauzl.Entry) => {
      const mode = (e.externalFileAttributes >>> 16) & 0xffff;
      out.push({
        name: e.fileName,
        size: e.uncompressedSize,
        compressedSize: e.compressedSize,
        mode,
        isDir: e.fileName.endsWith('/') || (mode & S_IFMT) === S_IFDIR,
        isSymlink: (mode & S_IFMT) === S_IFLNK,
      });
      zf.readEntry();
    });
    zf.on('end', () => resolve(out));
    zf.on('error', reject);
    zf.readEntry();
  });
}

/** Reads one member fully into memory (bounded). */
export async function readZipEntry(file: string, name: string, maxBytes: number): Promise<Buffer | null> {
  const zf = await openZip(file);
  return new Promise((resolve, reject) => {
    let found = false;
    zf.on('entry', (e: yauzl.Entry) => {
      if (e.fileName !== name) return zf.readEntry();
      found = true;
      if (e.uncompressedSize > maxBytes) {
        zf.close();
        return reject(new ArchiveError(`${name} is larger than ${maxBytes} bytes`));
      }
      zf.openReadStream(e, (err, rs) => {
        if (err) return reject(err);
        const chunks: Buffer[] = [];
        rs.on('data', (c: Buffer) => chunks.push(c));
        rs.on('end', () => {
          zf.close();
          resolve(Buffer.concat(chunks));
        });
        rs.on('error', reject);
      });
    });
    zf.on('end', () => {
      if (!found) resolve(null);
    });
    zf.on('error', reject);
    zf.readEntry();
  });
}

/**
 * Extracts a ZIP with path, size, count and symlink checks. Symlinks are skipped and reported
 * (app bundles from the App Store do not contain them; they are a common traversal vector).
 */
export async function extractZip(file: string, dest: string, limits: ExtractLimits): Promise<ExtractResult> {
  const zf = await openZip(file);
  if (zf.entryCount > limits.maxEntries) {
    zf.close();
    throw new ArchiveError(`The archive has ${zf.entryCount} entries; the limit is ${limits.maxEntries}`);
  }
  fs.mkdirSync(dest, { recursive: true });
  const destRoot = path.resolve(dest);
  const result: ExtractResult = { entries: 0, bytes: 0, skippedSymlinks: [] };
  const seen = new Set<string>();

  await new Promise<void>((resolve, reject) => {
    const fail = (e: unknown) => {
      zf.close();
      reject(e);
    };
    zf.on('error', fail);
    zf.on('end', () => resolve());
    zf.on('entry', (e: yauzl.Entry) => {
      void (async () => {
        if (limits.shouldCancel?.()) throw new ArchiveError('Cancelled');
        if (e.isEncrypted()) throw new ArchiveError(`Encrypted ZIP entries are not supported: ${e.fileName}`);
        const rel = safeRelativePath(e.fileName);
        if (!rel || (limits.filter && !limits.filter(rel))) return zf.readEntry();
        const mode = (e.externalFileAttributes >>> 16) & 0xffff;
        const target = path.join(destRoot, ...rel.split('/'));
        if (!target.startsWith(destRoot + path.sep)) throw new ArchiveError(`Archive entry escapes the extraction folder: ${e.fileName}`);
        const key = process.platform === 'win32' || process.platform === 'darwin' ? rel.toLowerCase() : rel;
        if (e.fileName.endsWith('/') || (mode & S_IFMT) === S_IFDIR) {
          fs.mkdirSync(target, { recursive: true });
          return zf.readEntry();
        }
        if ((mode & S_IFMT) === S_IFLNK) {
          result.skippedSymlinks.push(rel);
          return zf.readEntry();
        }
        if (seen.has(key)) throw new ArchiveError(`The archive contains the path ${rel} more than once (or differing only in letter case)`);
        seen.add(key);
        result.entries++;
        if (result.bytes + e.uncompressedSize > limits.maxTotalBytes) throw new ArchiveError(`The extracted size would exceed ${Math.round(limits.maxTotalBytes / 1048576)} MB`);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const rs = await new Promise<NodeJS.ReadableStream>((res, rej) => zf.openReadStream(e, (err, s) => (err ? rej(err) : res(s))));
        let written = 0;
        const guard = new Transform({
          transform(chunk: Buffer, _enc, cb) {
            written += chunk.length;
            if (written > e.uncompressedSize || result.bytes + written > limits.maxTotalBytes) return cb(new ArchiveError(`Entry ${rel} is larger than declared`));
            cb(null, chunk);
          },
        });
        await pipeline(rs, guard, fs.createWriteStream(target, { mode: mode & 0o111 ? 0o755 : 0o644 }));
        result.bytes += written;
        zf.readEntry();
      })().catch(fail);
    });
    zf.readEntry();
  });
  return result;
}

export interface ZipInput {
  /** Directory whose contents are added. */
  root: string;
  /** Path prefix inside the archive, e.g. "" so that Payload/ is at the top. */
  prefix?: string;
  compressionLevel?: number;
  shouldCancel?: () => boolean;
}

function isMachOHead(file: string): boolean {
  const fd = fs.openSync(file, 'r');
  try {
    const b = Buffer.alloc(4);
    if (fs.readSync(fd, b, 0, 4, 0) !== 4) return false;
    const le = b.readUInt32LE(0);
    const be = b.readUInt32BE(0);
    return le === 0xfeedfacf || le === 0xfeedface || be === 0xcafebabe || be === 0xcafebabf;
  } finally {
    fs.closeSync(fd);
  }
}

/** Packs a directory into a ZIP. Mach-O files get mode 755 so that unzip tools keep them executable. */
export async function createZip(input: ZipInput, outFile: string): Promise<number> {
  const zip = new yazl.ZipFile();
  const level = input.compressionLevel ?? 6;
  const walk = (dir: string, rel: string) => {
    const ents = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const ent of ents) {
      if (input.shouldCancel?.()) throw new ArchiveError('Cancelled');
      const full = path.join(dir, ent.name);
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        zip.addEmptyDirectory(r, { mode: 0o40755 } as any);
        walk(full, r);
      } else if (ent.isFile()) {
        const exec = isMachOHead(full);
        zip.addFile(full, r, { mode: exec ? 0o100755 : 0o100644, compress: level > 0, compressionLevel: level } as any);
      }
    }
  };
  walk(input.root, input.prefix ?? '');
  zip.end();
  await pipeline(zip.outputStream, fs.createWriteStream(outFile));
  return fs.statSync(outFile).size;
}
