import zlib from 'node:zlib';
import { errInfo, logger } from '../diag.js';

const log = logger('ipa');

const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

interface Chunk {
  type: string;
  data: Buffer;
}

function readChunks(buf: Buffer): Chunk[] {
  if (buf.length < 8 || !buf.subarray(0, 8).equals(SIG)) throw new Error('Not a PNG file');
  const out: Chunk[] = [];
  let p = 8;
  while (p + 12 <= buf.length) {
    const len = buf.readUInt32BE(p);
    const type = buf.toString('latin1', p + 4, p + 8);
    if (p + 12 + len > buf.length) throw new Error('Truncated PNG chunk');
    out.push({ type, data: buf.subarray(p + 8, p + 8 + len) });
    p += 12 + len;
    if (type === 'IEND') break;
  }
  return out;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(data: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

function paeth(a: number, b: number, c: number) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** Reverses PNG row filters in place-free fashion; returns raw scanlines without filter bytes. */
function unfilter(data: Buffer, width: number, height: number, bpp: number): Buffer {
  const stride = width * bpp;
  const out = Buffer.alloc(stride * height);
  let p = 0;
  for (let y = 0; y < height; y++) {
    const f = data[p++];
    const row = y * stride;
    const prev = row - stride;
    for (let x = 0; x < stride; x++) {
      const raw = data[p++];
      const a = x >= bpp ? out[row + x - bpp] : 0;
      const b = y > 0 ? out[prev + x] : 0;
      const c = x >= bpp && y > 0 ? out[prev + x - bpp] : 0;
      let v: number;
      switch (f) {
        case 0: v = raw; break;
        case 1: v = raw + a; break;
        case 2: v = raw + b; break;
        case 3: v = raw + ((a + b) >> 1); break;
        case 4: v = raw + paeth(a, b, c); break;
        default: throw new Error(`Unknown PNG filter ${f}`);
      }
      out[row + x] = v & 0xff;
    }
  }
  return out;
}

/**
 * Converts Apple's "CgBI" optimised PNG (raw deflate, BGRA, premultiplied alpha) into a standard
 * PNG that browsers can display. Ordinary PNGs are returned unchanged.
 */
export function normalizeIosPng(buf: Buffer): Buffer {
  const chunks = readChunks(buf);
  if (chunks[0]?.type !== 'CgBI') return buf;
  const ihdr = chunks.find((c) => c.type === 'IHDR');
  if (!ihdr) throw new Error('PNG has no IHDR');
  const width = ihdr.data.readUInt32BE(0);
  const height = ihdr.data.readUInt32BE(4);
  const depth = ihdr.data[8];
  const colorType = ihdr.data[9];
  const interlace = ihdr.data[12];
  if (depth !== 8 || colorType !== 6 || interlace !== 0) throw new Error('Unsupported CgBI PNG layout');
  if (width * height > 4096 * 4096) throw new Error('Icon is too large');
  const idat = Buffer.concat(chunks.filter((c) => c.type === 'IDAT').map((c) => c.data));
  const inflated = zlib.inflateRawSync(idat, { maxOutputLength: (width * 4 + 1) * height + 1024 });
  const pixels = unfilter(inflated, width, height, 4);
  const out = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    out[y * (width * 4 + 1)] = 0;
    for (let x = 0; x < width; x++) {
      const s = (y * width + x) * 4;
      const d = y * (width * 4 + 1) + 1 + x * 4;
      const bl = pixels[s];
      const g = pixels[s + 1];
      const r = pixels[s + 2];
      const al = pixels[s + 3];
      const un = (v: number) => (al === 0 ? 0 : Math.min(255, Math.round((v * 255) / al)));
      out[d] = un(r);
      out[d + 1] = un(g);
      out[d + 2] = un(bl);
      out[d + 3] = al;
    }
  }
  const header = Buffer.from(ihdr.data);
  return Buffer.concat([SIG, chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(out)), chunk('IEND', Buffer.alloc(0))]);
}

export function pngSize(buf: Buffer): { width: number; height: number } | null {
  try {
    const ihdr = readChunks(buf).find((c) => c.type === 'IHDR');
    return ihdr ? { width: ihdr.data.readUInt32BE(0), height: ihdr.data.readUInt32BE(4) } : null;
  } catch (e) {
    log.debug('PNG header could not be read', { err: errInfo(e).message });
    return null;
  }
}
