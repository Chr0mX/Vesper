import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import yazl from 'yazl';
import type { AppContext } from '../context.js';
import { getSettings } from '../context.js';
import type { VesperConfig } from '../config.js';
import { now } from '../db.js';
import { extractZip, listZip } from '../archive/zip.js';
import { readRecoveryFile, unwrapWithRecovery, type RecoveryFile } from '../security/keys.js';

/**
 * Backup file: "VBK1" | u32 header length | header JSON | records.
 * Each record: u32 ciphertext length | 12-byte nonce | ciphertext | 16-byte tag, AES-256-GCM with
 * AAD = sha256(header) | u64 index | final flag. The key is derived from the master key, so a
 * backup restores on another machine with the recovery key (which unwraps the master key).
 */
const MAGIC = Buffer.from('VBK1');
const CHUNK = 1 << 20;

export interface BackupHeader {
  version: 1;
  createdAt: number;
  host: string;
  includes: string[];
  salt: string;
  keyCheck: string;
  recovery: RecoveryFile | null;
}

export function backupKey(master: Buffer, salt: Buffer): Buffer {
  return Buffer.from(crypto.hkdfSync('sha256', master, salt, Buffer.from('vesper-backup-v1'), 32));
}

function keyCheck(key: Buffer) {
  return crypto.createHmac('sha256', key).update('vesper-backup-check').digest('base64');
}

function aad(headerHash: Buffer, index: number, final: boolean) {
  const b = Buffer.alloc(41);
  headerHash.copy(b, 0);
  b.writeBigUInt64BE(BigInt(index), 32);
  b[40] = final ? 1 : 0;
  return b;
}

export function readBackupHeader(file: string): { header: BackupHeader; bodyOffset: number; headerHash: Buffer } {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(8);
    fs.readSync(fd, head, 0, 8, 0);
    if (!head.subarray(0, 4).equals(MAGIC)) throw new Error('Not a Vesper backup file');
    const len = head.readUInt32BE(4);
    if (len > 1 << 20) throw new Error('Corrupt backup header');
    const hb = Buffer.alloc(len);
    fs.readSync(fd, hb, 0, len, 8);
    return { header: JSON.parse(hb.toString('utf8')) as BackupHeader, bodyOffset: 8 + len, headerHash: crypto.createHash('sha256').update(hb).digest() };
  } finally {
    fs.closeSync(fd);
  }
}

/** Resolves the backup key from the local master key or, if given, the recovery key. */
export function keyForBackup(header: BackupHeader, opts: { master?: Buffer; recoveryKey?: string }): { key: Buffer; master: Buffer; via: 'master' | 'recovery' } {
  const salt = Buffer.from(header.salt, 'base64');
  if (opts.master) {
    const k = backupKey(opts.master, salt);
    if (keyCheck(k) === header.keyCheck) return { key: k, master: opts.master, via: 'master' };
  }
  if (opts.recoveryKey) {
    if (!header.recovery) throw new Error('The backup does not contain the recovery data');
    const master = unwrapWithRecovery(header.recovery, opts.recoveryKey);
    const k = backupKey(master, salt);
    if (keyCheck(k) === header.keyCheck) return { key: k, master, via: 'recovery' };
  }
  throw new Error(opts.recoveryKey ? 'The recovery key does not decrypt this backup' : 'This backup was made with a different master key; provide the recovery key');
}

export async function decryptBackup(file: string, key: Buffer, outFile: string): Promise<void> {
  const { bodyOffset, headerHash } = readBackupHeader(file);
  const fd = fs.openSync(file, 'r');
  const out = fs.openSync(outFile, 'w', 0o600);
  try {
    let pos = bodyOffset;
    let index = 0;
    let sawFinal = false;
    const lenBuf = Buffer.alloc(4);
    const size = fs.fstatSync(fd).size;
    while (pos < size) {
      if (sawFinal) throw new Error('Data after the final backup record');
      fs.readSync(fd, lenBuf, 0, 4, pos);
      const len = lenBuf.readUInt32BE(0);
      if (len > CHUNK + 16) throw new Error('Corrupt backup record');
      const rec = Buffer.alloc(12 + len + 16);
      if (fs.readSync(fd, rec, 0, rec.length, pos + 4) !== rec.length) throw new Error('The backup file is truncated');
      const final = pos + 4 + rec.length >= size;
      const d = crypto.createDecipheriv('aes-256-gcm', key, rec.subarray(0, 12));
      d.setAAD(aad(headerHash, index, final));
      d.setAuthTag(rec.subarray(12 + len));
      const plain = Buffer.concat([d.update(rec.subarray(12, 12 + len)), d.final()]);
      fs.writeSync(out, plain);
      pos += 4 + rec.length;
      index++;
      sawFinal = final;
    }
    if (!sawFinal) throw new Error('The backup file is truncated');
  } finally {
    fs.closeSync(fd);
    fs.closeSync(out);
  }
}

export class BackupService {
  private timer: NodeJS.Timeout | null = null;
  private busy = false;

  constructor(private ctx: AppContext, private master: Buffer) {}

  destination(): string {
    const d = getSettings(this.ctx.db).backup.destination || this.ctx.cfg.paths.backups;
    fs.mkdirSync(d, { recursive: true });
    return d;
  }

  list() {
    return this.ctx.db.all('SELECT b.*, u.username FROM backups b LEFT JOIN users u ON u.id = b.created_by ORDER BY created_at DESC').map((b) => ({
      id: b.id, path: b.path, file: path.basename(b.path), size: b.size, createdAt: b.created_at, createdBy: b.username ?? 'scheduled', kind: b.kind,
      verifiedAt: b.verified_at, verifyResult: b.verify_result, exists: fs.existsSync(b.path),
    }));
  }

  async create(createdBy: number | null, opts: { includeIpas?: boolean; kind?: 'manual' | 'scheduled' } = {}) {
    if (this.busy) throw new Error('A backup is already running');
    this.busy = true;
    const p = this.ctx.cfg.paths;
    const work = fs.mkdtempSync(path.join(p.temp, 'backup-'));
    try {
      const snapshot = path.join(work, 'vesper.sqlite');
      this.ctx.db.backupTo(snapshot);
      const includeIpas = opts.includeIpas ?? getSettings(this.ctx.db).backup.includeIpas;
      const zip = new yazl.ZipFile();
      const includes = ['database', 'certificates', 'profiles', 'tweaks', 'secrets', 'config'];
      zip.addFile(snapshot, 'db/vesper.sqlite');
      const addDir = (dir: string, prefix: string, filter?: (n: string) => boolean) => {
        if (!fs.existsSync(dir)) return;
        for (const name of fs.readdirSync(dir)) {
          const full = path.join(dir, name);
          if (fs.statSync(full).isFile() && (!filter || filter(name))) zip.addFile(full, `${prefix}/${name}`);
        }
      };
      addDir(p.certificates, 'certificates');
      addDir(p.profiles, 'profiles');
      addDir(p.tweaks, 'tweaks');
      // The master key itself is never in a backup; recovery.json is (it is wrapped by the recovery key).
      addDir(p.secrets, 'secrets', (n) => !n.startsWith('master.key'));
      const cfgFile = path.join(this.ctx.cfg.dataDir, 'vesper.config.json');
      if (fs.existsSync(cfgFile)) zip.addFile(cfgFile, 'config/vesper.config.json');
      if (includeIpas) {
        includes.push('ipas');
        addDir(p.ipas, 'ipas');
      }
      zip.end();

      const salt = crypto.randomBytes(16);
      const key = backupKey(this.master, salt);
      const header: BackupHeader = { version: 1, createdAt: now(), host: os.hostname(), includes, salt: salt.toString('base64'), keyCheck: keyCheck(key), recovery: readRecoveryFile(p.secrets) };
      const hb = Buffer.from(JSON.stringify(header));
      const headerHash = crypto.createHash('sha256').update(hb).digest();
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const dest = path.join(this.destination(), `vesper-backup-${stamp}.vbk`);
      const partial = `${dest}.part`;
      const out = fs.openSync(partial, 'w', 0o600);
      try {
        const head = Buffer.alloc(8);
        MAGIC.copy(head);
        head.writeUInt32BE(hb.length, 4);
        fs.writeSync(out, head);
        fs.writeSync(out, hb);
        let index = 0;
        let pending: Buffer = Buffer.alloc(0);
        const writeRecord = (plain: Buffer, final: boolean) => {
          const nonce = crypto.randomBytes(12);
          const c = crypto.createCipheriv('aes-256-gcm', key, nonce);
          c.setAAD(aad(headerHash, index++, final));
          const ct = Buffer.concat([c.update(plain), c.final()]);
          const len = Buffer.alloc(4);
          len.writeUInt32BE(ct.length);
          fs.writeSync(out, Buffer.concat([len, nonce, ct, c.getAuthTag()]));
        };
        for await (const chunk of zip.outputStream as AsyncIterable<Buffer>) {
          pending = Buffer.concat([pending, chunk]);
          while (pending.length > CHUNK) {
            writeRecord(pending.subarray(0, CHUNK), false);
            pending = pending.subarray(CHUNK);
          }
        }
        writeRecord(pending, true);
      } finally {
        fs.closeSync(out);
      }
      fs.renameSync(partial, dest);
      const size = fs.statSync(dest).size;
      const id = this.ctx.db.run('INSERT INTO backups (path, size, created_at, created_by, kind) VALUES (?, ?, ?, ?, ?)', dest, size, now(), createdBy, opts.kind ?? 'manual').lastInsertRowid;
      this.prune();
      return { id, path: dest, size };
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
      this.busy = false;
    }
  }

  /** Decrypts the backup to a temporary file, checks the archive and the database snapshot. */
  async verify(id: number, recoveryKey?: string) {
    const b = this.ctx.db.get('SELECT * FROM backups WHERE id = ?', id);
    if (!b) throw new Error('Backup not found');
    const work = fs.mkdtempSync(path.join(this.ctx.cfg.paths.temp, 'verify-'));
    const checks: string[] = [];
    let ok = false;
    try {
      const { header } = readBackupHeader(b.path);
      const { key, via } = keyForBackup(header, { master: recoveryKey ? undefined : this.master, recoveryKey });
      checks.push(via === 'recovery' ? 'Decrypted with the recovery key' : 'Decrypted with the master key');
      if (!recoveryKey) checks.push(header.recovery ? 'Recovery data present (restoring elsewhere needs the recovery key)' : 'No recovery data in the backup');
      const zipFile = path.join(work, 'backup.zip');
      await decryptBackup(b.path, key, zipFile);
      checks.push('All records authenticated');
      const entries = await listZip(zipFile, 1000000);
      if (!entries.some((e) => e.name === 'db/vesper.sqlite')) throw new Error('The database snapshot is missing');
      await extractZip(zipFile, path.join(work, 'x'), { maxEntries: 1000000, maxTotalBytes: Number.MAX_SAFE_INTEGER, filter: (n) => n === 'db/vesper.sqlite' });
      const db = new DatabaseSync(path.join(work, 'x', 'db', 'vesper.sqlite'), { readOnly: true });
      const integrity = (db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check;
      const users = (db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n;
      db.close();
      if (integrity !== 'ok') throw new Error(`Database integrity check: ${integrity}`);
      checks.push(`Database integrity ok (${users} users), ${entries.length} files`);
      ok = true;
    } catch (e) {
      checks.push(`Failed: ${(e as Error).message}`);
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
    const result = `${ok ? 'OK' : 'FAILED'}: ${checks.join('; ')}`;
    this.ctx.db.run('UPDATE backups SET verified_at = ?, verify_result = ? WHERE id = ?', now(), result, id);
    return { ok, checks };
  }

  delete(id: number) {
    const b = this.ctx.db.get('SELECT * FROM backups WHERE id = ?', id);
    if (!b) return;
    fs.rmSync(b.path, { force: true });
    this.ctx.db.run('DELETE FROM backups WHERE id = ?', id);
  }

  private prune() {
    const keep = getSettings(this.ctx.db).backup.keep;
    if (keep <= 0) return;
    const scheduled = this.ctx.db.all("SELECT id FROM backups WHERE kind = 'scheduled' ORDER BY created_at DESC");
    for (const b of scheduled.slice(keep)) this.delete(b.id);
  }

  startScheduler() {
    this.timer = setInterval(() => {
      const s = getSettings(this.ctx.db).backup;
      if (!s.enabled || this.busy) return;
      const last = this.ctx.db.scalar("SELECT COALESCE(MAX(created_at), 0) FROM backups WHERE kind = 'scheduled'");
      if (Date.now() - last < s.intervalHours * 3600000) return;
      this.create(null, { kind: 'scheduled' }).catch((e) => this.ctx.db.run('INSERT INTO audit (ts, action, details) VALUES (?, ?, ?)', now(), 'backup.failed', JSON.stringify({ error: String(e) })));
    }, 5 * 60000);
    this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }
}

/** Restores a backup into a stopped installation (CLI). Existing data folders are moved aside, not deleted. */
export async function restoreBackup(cfg: VesperConfig, file: string, key: Buffer): Promise<{ movedTo: string }> {
  const p = cfg.paths;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'vesper-restore-'));
  try {
    const zipFile = path.join(work, 'backup.zip');
    await decryptBackup(file, key, zipFile);
    const x = path.join(work, 'x');
    await extractZip(zipFile, x, { maxEntries: 2000000, maxTotalBytes: Number.MAX_SAFE_INTEGER });
    const aside = path.join(cfg.dataDir, `pre-restore-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`);
    fs.mkdirSync(aside, { recursive: true });
    const map: [string, string][] = [['db', p.database], ['certificates', p.certificates], ['profiles', p.profiles], ['tweaks', p.tweaks], ['secrets', p.secrets], ['ipas', p.ipas]];
    for (const [src, dest] of map) {
      const from = path.join(x, src);
      if (!fs.existsSync(from)) continue;
      if (fs.existsSync(dest)) {
        // Keep the local master key file: it is not part of the backup.
        fs.cpSync(dest, path.join(aside, src), { recursive: true });
        for (const n of fs.readdirSync(dest)) if (!(src === 'secrets' && n.startsWith('master.key'))) fs.rmSync(path.join(dest, n), { recursive: true, force: true });
      }
      fs.mkdirSync(dest, { recursive: true });
      for (const n of fs.readdirSync(from)) fs.cpSync(path.join(from, n), path.join(dest, n === 'vesper.sqlite' && src === 'db' ? 'vesper.sqlite' : n), { recursive: true });
    }
    for (const n of ['vesper.sqlite-wal', 'vesper.sqlite-shm']) fs.rmSync(path.join(p.database, n), { force: true });
    return { movedTo: aside };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}
