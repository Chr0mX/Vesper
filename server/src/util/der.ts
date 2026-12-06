/** Minimal DER reading/writing helpers used where exact byte control matters (CMS, OCSP). */

export interface Tlv {
  tag: number;
  start: number; // first byte of the TLV
  bodyStart: number;
  end: number; // exclusive
}

export function readTlv(buf: Buffer, off = 0): Tlv {
  if (off + 2 > buf.length) throw new Error('DER: truncated');
  const tag = buf[off];
  if ((tag & 0x1f) === 0x1f) throw new Error('DER: multi-byte tags are not supported');
  let len = buf[off + 1];
  let p = off + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n === 0 || n > 4) throw new Error('DER: unsupported length');
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + buf[p + i];
    p += n;
  }
  if (p + len > buf.length) throw new Error('DER: length runs past end');
  return { tag, start: off, bodyStart: p, end: p + len };
}

export function children(buf: Buffer, parent: Tlv): Tlv[] {
  const out: Tlv[] = [];
  let p = parent.bodyStart;
  while (p < parent.end) {
    const t = readTlv(buf, p);
    out.push(t);
    p = t.end;
  }
  return out;
}

export const raw = (buf: Buffer, t: Tlv) => buf.subarray(t.start, t.end);
export const body = (buf: Buffer, t: Tlv) => buf.subarray(t.bodyStart, t.end);

export function len(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n = Math.floor(n / 256);
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

export const tlv = (tag: number, ...parts: Buffer[]) => {
  const b = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), len(b.length), b]);
};
export const seq = (...parts: Buffer[]) => tlv(0x30, ...parts);
export const set = (...parts: Buffer[]) => tlv(0x31, ...parts);
export const octet = (b: Buffer) => tlv(0x04, b);
export const nul = () => Buffer.from([0x05, 0x00]);
export const intSmall = (n: number) => tlv(0x02, Buffer.from([n]));
export const ctx = (n: number, ...parts: Buffer[]) => tlv(0xa0 | n, ...parts);

export function oid(dotted: string): Buffer {
  const parts = dotted.split('.').map(Number);
  const bytes: number[] = [parts[0] * 40 + parts[1]];
  for (const p of parts.slice(2)) {
    const enc: number[] = [p & 0x7f];
    let v = Math.floor(p / 128);
    while (v > 0) {
      enc.unshift((v & 0x7f) | 0x80);
      v = Math.floor(v / 128);
    }
    bytes.push(...enc);
  }
  return tlv(0x06, Buffer.from(bytes));
}

export function oidToString(b: Buffer): string {
  const out: number[] = [Math.floor(b[0] / 40), b[0] % 40];
  let v = 0;
  for (let i = 1; i < b.length; i++) {
    v = v * 128 + (b[i] & 0x7f);
    if (!(b[i] & 0x80)) {
      out.push(v);
      v = 0;
    }
  }
  return out.join('.');
}

export function utcTime(d: Date): Buffer {
  const p = (n: number) => String(n).padStart(2, '0');
  const s = `${p(d.getUTCFullYear() % 100)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  return tlv(0x17, Buffer.from(s, 'ascii'));
}

/** DER SET OF: elements sorted by their encodings. */
export function setOfSorted(items: Buffer[]): Buffer {
  return set(...[...items].sort(Buffer.compare));
}

/** Certificate fields needed for CMS and OCSP, taken as raw DER slices. */
export function certParts(certDer: Buffer) {
  const root = readTlv(certDer, 0);
  const [tbs] = children(certDer, root);
  const tbsKids = children(certDer, tbs);
  let i = 0;
  if (tbsKids[0].tag === 0xa0) i = 1; // explicit version
  const serial = tbsKids[i];
  const issuer = tbsKids[i + 2];
  const subject = tbsKids[i + 4];
  const spki = tbsKids[i + 5];
  const spkiKids = children(certDer, spki);
  const bitString = spkiKids[1];
  return {
    serialDer: raw(certDer, serial),
    serialBody: body(certDer, serial),
    issuerDer: raw(certDer, issuer),
    subjectDer: raw(certDer, subject),
    /** subjectPublicKey bits without the unused-bits byte */
    publicKeyBits: certDer.subarray(bitString.bodyStart + 1, bitString.end),
  };
}
