/**
 * Property list reading (XML and binary) and XML writing.
 * Real numbers are kept as PlistReal so that rewriting a plist does not turn <real> into <integer>.
 */

export class PlistReal {
  constructor(readonly value: number) {}
  valueOf() { return this.value; }
}

export type PlistValue =
  | string
  | number
  | bigint
  | boolean
  | Buffer
  | Date
  | PlistReal
  | PlistValue[]
  | { [key: string]: PlistValue };

export type PlistDict = { [key: string]: PlistValue };

export function isDict(v: unknown): v is PlistDict {
  return !!v && typeof v === 'object' && !Array.isArray(v) && !Buffer.isBuffer(v) && !(v instanceof Date) && !(v instanceof PlistReal);
}

// ---------------------------------------------------------------- XML parsing

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (_, e: string) => {
    if (e === 'lt') return '<';
    if (e === 'gt') return '>';
    if (e === 'amp') return '&';
    if (e === 'quot') return '"';
    if (e === 'apos') return "'";
    const code = e.startsWith('#x') ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return String.fromCodePoint(code);
  });
}

class XmlCursor {
  pos = 0;
  constructor(readonly s: string) {}

  skipMisc() {
    for (;;) {
      while (this.pos < this.s.length && /\s/.test(this.s[this.pos])) this.pos++;
      if (this.s.startsWith('<?', this.pos)) this.pos = this.expectIndex('?>') + 2;
      else if (this.s.startsWith('<!--', this.pos)) this.pos = this.expectIndex('-->') + 3;
      else if (this.s.startsWith('<!', this.pos)) this.pos = this.expectIndex('>') + 1;
      else break;
    }
  }

  expectIndex(token: string): number {
    const i = this.s.indexOf(token, this.pos);
    if (i < 0) throw new Error(`Malformed plist: missing ${token}`);
    return i;
  }

  /** Reads "<name ...>" or "<name/>". */
  openTag(): { name: string; selfClosing: boolean } {
    this.skipMisc();
    if (this.s[this.pos] !== '<') throw new Error(`Malformed plist at offset ${this.pos}`);
    const end = this.expectIndex('>');
    const inner = this.s.slice(this.pos + 1, end).trim();
    this.pos = end + 1;
    const selfClosing = inner.endsWith('/');
    const name = (selfClosing ? inner.slice(0, -1) : inner).trim().split(/\s+/)[0];
    return { name, selfClosing };
  }

  textUntilClose(name: string): string {
    const close = `</${name}>`;
    const end = this.expectIndex(close);
    const text = this.s.slice(this.pos, end);
    this.pos = end + close.length;
    return text;
  }

  peekClose(name: string): boolean {
    this.skipMisc();
    return this.s.startsWith(`</${name}>`, this.pos);
  }

  consumeClose(name: string) {
    this.skipMisc();
    const close = `</${name}>`;
    if (!this.s.startsWith(close, this.pos)) throw new Error(`Malformed plist: expected ${close}`);
    this.pos += close.length;
  }
}

function parseXmlValue(c: XmlCursor, depth: number): PlistValue {
  if (depth > 64) throw new Error('Plist nesting too deep');
  const { name, selfClosing } = c.openTag();
  switch (name) {
    case 'dict': {
      const out: PlistDict = {};
      if (selfClosing) return out;
      while (!c.peekClose('dict')) {
        const k = c.openTag();
        if (k.name !== 'key') throw new Error(`Malformed plist: expected <key>, found <${k.name}>`);
        const key = k.selfClosing ? '' : decodeEntities(c.textUntilClose('key'));
        out[key] = parseXmlValue(c, depth + 1);
      }
      c.consumeClose('dict');
      return out;
    }
    case 'array': {
      const out: PlistValue[] = [];
      if (selfClosing) return out;
      while (!c.peekClose('array')) out.push(parseXmlValue(c, depth + 1));
      c.consumeClose('array');
      return out;
    }
    case 'string':
      return selfClosing ? '' : decodeEntities(c.textUntilClose('string'));
    case 'integer': {
      const t = selfClosing ? '0' : c.textUntilClose('integer').trim();
      const n = Number(t);
      if (!Number.isFinite(n) || !/^[+-]?(0x[0-9a-f]+|\d+)$/i.test(t)) throw new Error(`Invalid integer ${t}`);
      return Number.isSafeInteger(n) ? n : BigInt(t);
    }
    case 'real': {
      const t = selfClosing ? '0' : c.textUntilClose('real').trim();
      return new PlistReal(Number(t));
    }
    case 'true':
      if (!selfClosing) c.textUntilClose('true');
      return true;
    case 'false':
      if (!selfClosing) c.textUntilClose('false');
      return false;
    case 'data':
      return Buffer.from(selfClosing ? '' : c.textUntilClose('data').replace(/\s+/g, ''), 'base64');
    case 'date':
      return new Date(selfClosing ? 0 : c.textUntilClose('date').trim());
    default:
      throw new Error(`Unsupported plist element <${name}>`);
  }
}

export function parseXmlPlist(text: string): PlistValue {
  const c = new XmlCursor(text);
  const root = c.openTag();
  if (root.name !== 'plist') {
    c.pos = 0;
    return parseXmlValue(c, 0);
  }
  const v = parseXmlValue(c, 0);
  c.consumeClose('plist');
  return v;
}

// ---------------------------------------------------------------- binary parsing

export function parseBinaryPlist(buf: Buffer): PlistValue {
  if (buf.length < 40 || buf.toString('latin1', 0, 6) !== 'bplist') throw new Error('Not a binary plist');
  const trailer = buf.subarray(buf.length - 32);
  const offsetSize = trailer[6];
  const refSize = trailer[7];
  const numObjects = Number(trailer.readBigUInt64BE(8));
  const topObject = Number(trailer.readBigUInt64BE(16));
  const tableOffset = Number(trailer.readBigUInt64BE(24));
  if (numObjects > 5_000_000 || tableOffset + numObjects * offsetSize > buf.length - 32) throw new Error('Corrupt binary plist');

  const readUInt = (off: number, size: number): number => {
    let v = 0;
    for (let i = 0; i < size; i++) v = v * 256 + buf[off + i];
    return v;
  };
  const offsets = new Array<number>(numObjects);
  for (let i = 0; i < numObjects; i++) offsets[i] = readUInt(tableOffset + i * offsetSize, offsetSize);

  const parseObj = (ref: number, depth: number): PlistValue => {
    if (depth > 64 || ref >= numObjects) throw new Error('Corrupt binary plist reference');
    let off = offsets[ref];
    const marker = buf[off];
    const type = marker >> 4;
    const info = marker & 0x0f;
    const lengthAndStart = (): [number, number] => {
      if (info !== 0x0f) return [info, off + 1];
      const intMarker = buf[off + 1];
      const sz = 1 << (intMarker & 0x0f);
      return [readUInt(off + 2, sz), off + 2 + sz];
    };
    switch (type) {
      case 0x0:
        if (marker === 0x08) return false;
        if (marker === 0x09) return true;
        return '';
      case 0x1: {
        const size = 1 << info;
        if (size === 8) {
          const v = buf.readBigInt64BE(off + 1);
          return v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v;
        }
        if (size === 16) return buf.readBigInt64BE(off + 9);
        return readUInt(off + 1, size);
      }
      case 0x2:
        return new PlistReal(info === 2 ? buf.readFloatBE(off + 1) : buf.readDoubleBE(off + 1));
      case 0x3:
        return new Date(Date.UTC(2001, 0, 1) + buf.readDoubleBE(off + 1) * 1000);
      case 0x4: {
        const [len, start] = lengthAndStart();
        return Buffer.from(buf.subarray(start, start + len));
      }
      case 0x5: {
        const [len, start] = lengthAndStart();
        return buf.toString('latin1', start, start + len);
      }
      case 0x6: {
        const [len, start] = lengthAndStart();
        const chars = Buffer.from(buf.subarray(start, start + len * 2));
        chars.swap16();
        return chars.toString('utf16le');
      }
      case 0x8:
        return buf.subarray(off + 1, off + 2 + info).toString('hex');
      case 0xa: {
        const [len, start] = lengthAndStart();
        const out: PlistValue[] = [];
        for (let i = 0; i < len; i++) out.push(parseObj(readUInt(start + i * refSize, refSize), depth + 1));
        return out;
      }
      case 0xd: {
        const [len, start] = lengthAndStart();
        const out: PlistDict = {};
        for (let i = 0; i < len; i++) {
          const k = parseObj(readUInt(start + i * refSize, refSize), depth + 1);
          const v = parseObj(readUInt(start + (len + i) * refSize, refSize), depth + 1);
          out[String(k)] = v;
        }
        return out;
      }
      default:
        throw new Error(`Unsupported binary plist object type 0x${type.toString(16)}`);
    }
  };
  return parseObj(topObject, 0);
}

export function parsePlist(data: Buffer | string): PlistValue {
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  if (buf.length >= 6 && buf.toString('latin1', 0, 6) === 'bplist') return parseBinaryPlist(buf);
  let text = buf.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return parseXmlPlist(text);
}

export function parsePlistDict(data: Buffer | string): PlistDict {
  const v = parsePlist(data);
  if (!isDict(v)) throw new Error('Plist root is not a dictionary');
  return v;
}

// ---------------------------------------------------------------- XML writing

function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function writeValue(v: PlistValue, indent: string, out: string[]): void {
  if (typeof v === 'string') out.push(`${indent}<string>${escapeXml(v)}</string>`);
  else if (typeof v === 'boolean') out.push(`${indent}<${v ? 'true' : 'false'}/>`);
  else if (typeof v === 'bigint') out.push(`${indent}<integer>${v.toString()}</integer>`);
  else if (typeof v === 'number') {
    if (Number.isInteger(v)) out.push(`${indent}<integer>${v}</integer>`);
    else out.push(`${indent}<real>${v}</real>`);
  } else if (v instanceof PlistReal) out.push(`${indent}<real>${Number.isInteger(v.value) ? v.value : v.value}</real>`);
  else if (Buffer.isBuffer(v)) {
    // Same layout as Apple's codesign and zsign: tags on their own lines, base64 unwrapped.
    out.push(`${indent}<data>`, `${indent}${v.toString('base64')}`, `${indent}</data>`);
  } else if (v instanceof Date) out.push(`${indent}<date>${v.toISOString().replace(/\.\d{3}Z$/, 'Z')}</date>`);
  else if (Array.isArray(v)) {
    if (!v.length) out.push(`${indent}<array/>`);
    else {
      out.push(`${indent}<array>`);
      for (const x of v) writeValue(x, `${indent}\t`, out);
      out.push(`${indent}</array>`);
    }
  } else if (isDict(v)) {
    const keys = Object.keys(v);
    if (!keys.length) out.push(`${indent}<dict/>`);
    else {
      out.push(`${indent}<dict>`);
      for (const k of keys) {
        if (v[k] === undefined) continue;
        out.push(`${indent}\t<key>${escapeXml(k)}</key>`);
        writeValue(v[k], `${indent}\t`, out);
      }
      out.push(`${indent}</dict>`);
    }
  } else throw new Error(`Cannot write plist value of type ${typeof v}`);
}

export function buildXmlPlist(v: PlistValue): string {
  const out = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
  ];
  writeValue(v, '', out);
  out.push('</plist>', '');
  return out.join('\n');
}

/** Sorts dictionary keys by byte order, recursively (deterministic output for signatures). */
export function sortedDict(v: PlistValue): PlistValue {
  if (Array.isArray(v)) return v.map(sortedDict);
  if (isDict(v)) {
    const out: PlistDict = {};
    for (const k of Object.keys(v).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))) out[k] = sortedDict(v[k]);
    return out;
  }
  return v;
}

/** Converts plist values to JSON-safe values for the API (data becomes base64, dates ISO strings). */
export function plistToJson(v: PlistValue): unknown {
  if (Buffer.isBuffer(v)) return { $data: v.toString('base64') };
  if (v instanceof Date) return v.toISOString();
  if (v instanceof PlistReal) return v.value;
  if (typeof v === 'bigint') return v.toString();
  if (Array.isArray(v)) return v.map(plistToJson);
  if (isDict(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plistToJson(x)]));
  return v;
}
