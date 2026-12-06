import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Envelope encryption: every blob gets its own random data key, which is wrapped with the
 * master key. The associated data binds a blob to its purpose so blobs cannot be swapped.
 *
 * Layout: "VSV1" | wrapIv(12) | wrapTag(16) | wrappedKey(32) | iv(12) | tag(16) | ciphertext
 */
const MAGIC = Buffer.from('VSV1');

export class Vault {
  constructor(private readonly master: Buffer) {
    if (master.length !== 32) throw new Error('Master key must be 32 bytes');
  }

  encrypt(plain: Buffer, purpose: string): Buffer {
    const aad = Buffer.from(purpose, 'utf8');
    const dek = crypto.randomBytes(32);
    const wrapIv = crypto.randomBytes(12);
    const w = crypto.createCipheriv('aes-256-gcm', this.master, wrapIv);
    w.setAAD(aad);
    const wrapped = Buffer.concat([w.update(dek), w.final()]);
    const wrapTag = w.getAuthTag();
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', dek, iv);
    c.setAAD(aad);
    const ct = Buffer.concat([c.update(plain), c.final()]);
    dek.fill(0);
    return Buffer.concat([MAGIC, wrapIv, wrapTag, wrapped, iv, c.getAuthTag(), ct]);
  }

  decrypt(blob: Buffer, purpose: string): Buffer {
    if (blob.length < 4 + 12 + 16 + 32 + 12 + 16 || !blob.subarray(0, 4).equals(MAGIC)) {
      throw new Error('Not a Vesper encrypted blob');
    }
    const aad = Buffer.from(purpose, 'utf8');
    let o = 4;
    const take = (n: number) => blob.subarray(o, (o += n));
    const wrapIv = take(12), wrapTag = take(16), wrapped = take(32), iv = take(12), tag = take(16);
    const ct = blob.subarray(o);
    try {
      const w = crypto.createDecipheriv('aes-256-gcm', this.master, wrapIv);
      w.setAAD(aad);
      w.setAuthTag(wrapTag);
      const dek = Buffer.concat([w.update(wrapped), w.final()]);
      const d = crypto.createDecipheriv('aes-256-gcm', dek, iv);
      d.setAAD(aad);
      d.setAuthTag(tag);
      const out = Buffer.concat([d.update(ct), d.final()]);
      dek.fill(0);
      return out;
    } catch {
      throw new Error(`Decryption failed for ${purpose}: wrong key or corrupted data`);
    }
  }

  encryptJson(value: unknown, purpose: string): string {
    return this.encrypt(Buffer.from(JSON.stringify(value)), purpose).toString('base64');
  }

  decryptJson<T>(b64: string, purpose: string): T {
    return JSON.parse(this.decrypt(Buffer.from(b64, 'base64'), purpose).toString('utf8')) as T;
  }

  writeFile(file: string, plain: Buffer, purpose: string): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, this.encrypt(plain, purpose), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  readFile(file: string, purpose: string): Buffer {
    return this.decrypt(fs.readFileSync(file), purpose);
  }
}

/** Overwrites a file before removing it. On SSDs this is best effort; the content is encrypted anyway. */
export function secureDelete(file: string): void {
  try {
    const size = fs.statSync(file).size;
    const fd = fs.openSync(file, 'r+');
    try {
      const chunk = Buffer.alloc(Math.min(size, 1 << 20));
      for (let off = 0; off < size; off += chunk.length) {
        crypto.randomFillSync(chunk);
        fs.writeSync(fd, chunk, 0, Math.min(chunk.length, size - off), off);
      }
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // fall through to unlink
  }
  fs.rmSync(file, { force: true });
}
