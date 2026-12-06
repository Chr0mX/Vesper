import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { KeyProviderKind } from '../config.js';

/**
 * Master key handling (spec 19.3.1). The master key protects data keys; it is held by a
 * replaceable provider and can always be recovered from the recovery key, which is what
 * makes backups restorable on another machine or operating system.
 */

const MASTER_FILE = 'master.key';
const DPAPI_FILE = 'master.key.dpapi';
const RECOVERY_FILE = 'recovery.json';
const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };

export interface KeyProvider {
  readonly kind: Exclude<KeyProviderKind, 'auto'>;
  exists(): boolean;
  load(): Buffer;
  store(key: Buffer): void;
  describe(): string;
}

class FileKeyProvider implements KeyProvider {
  readonly kind = 'file' as const;
  constructor(private dir: string) {}
  private get file() { return path.join(this.dir, MASTER_FILE); }
  exists() { return fs.existsSync(this.file); }
  load() {
    const key = Buffer.from(fs.readFileSync(this.file, 'utf8').trim(), 'base64');
    if (key.length !== 32) throw new Error(`${this.file} does not contain a 32-byte key`);
    return key;
  }
  store(key: Buffer) {
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(this.file, key.toString('base64'), { mode: 0o600 });
  }
  describe() { return `key file ${this.file}`; }
}

/** Windows DPAPI (machine scope) through the built-in Windows PowerShell; no native module needed. */
class DpapiKeyProvider implements KeyProvider {
  readonly kind = 'dpapi' as const;
  constructor(private dir: string) {}
  private get file() { return path.join(this.dir, DPAPI_FILE); }
  private ps(script: string, input: string): string {
    return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, VESPER_DPAPI_IN: input },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30000,
    }).trim();
  }
  exists() { return fs.existsSync(this.file); }
  load() {
    const script = "Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String($env:VESPER_DPAPI_IN); " +
      '$p=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,[System.Security.Cryptography.DataProtectionScope]::LocalMachine); [Convert]::ToBase64String($p)';
    const key = Buffer.from(this.ps(script, fs.readFileSync(this.file, 'utf8').trim()), 'base64');
    if (key.length !== 32) throw new Error('DPAPI returned a key of unexpected length');
    return key;
  }
  store(key: Buffer) {
    const script = "Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String($env:VESPER_DPAPI_IN); " +
      '$p=[System.Security.Cryptography.ProtectedData]::Protect($b,$null,[System.Security.Cryptography.DataProtectionScope]::LocalMachine); [Convert]::ToBase64String($p)';
    const wrapped = this.ps(script, key.toString('base64'));
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(this.file, wrapped, { mode: 0o600 });
  }
  describe() { return `Windows DPAPI (machine scope), ${this.file}`; }
}

class EnvKeyProvider implements KeyProvider {
  readonly kind = 'env' as const;
  exists() { return !!process.env.VESPER_MASTER_KEY; }
  load() {
    const key = Buffer.from(process.env.VESPER_MASTER_KEY || '', 'base64');
    if (key.length !== 32) throw new Error('VESPER_MASTER_KEY must be a base64-encoded 32-byte key');
    return key;
  }
  store() {
    throw new Error('The env key provider cannot store keys; set VESPER_MASTER_KEY yourself');
  }
  describe() { return 'environment variable VESPER_MASTER_KEY'; }
}

export function createKeyProvider(kind: KeyProviderKind, secretsDir: string): KeyProvider {
  const resolved = kind === 'auto' ? (process.platform === 'win32' ? 'dpapi' : 'file') : kind;
  if (resolved === 'dpapi') {
    if (process.platform !== 'win32') throw new Error('The dpapi key provider only works on Windows');
    return new DpapiKeyProvider(secretsDir);
  }
  if (resolved === 'env') return new EnvKeyProvider();
  return new FileKeyProvider(secretsDir);
}

// ---- Recovery key ---------------------------------------------------------------------------

const B32 = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I, O, 0, 1 to avoid misreading

export function formatRecoveryKey(bytes: Buffer): string {
  let bits = '';
  for (const b of bytes) bits += b.toString(2).padStart(8, '0');
  let out = '';
  for (let i = 0; i + 5 <= bits.length; i += 5) out += B32[parseInt(bits.slice(i, i + 5), 2)];
  return out.match(/.{1,5}/g)!.join('-');
}

export function normalizeRecoveryKey(text: string): string {
  return text.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export interface RecoveryFile {
  version: 1;
  salt: string;
  iv: string;
  tag: string;
  wrapped: string;
  createdAt: number;
}

function kekFrom(recovery: string, salt: Buffer): Buffer {
  return crypto.scryptSync(normalizeRecoveryKey(recovery), salt, 32, SCRYPT);
}

export function wrapForRecovery(master: Buffer, recovery: string): RecoveryFile {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', kekFrom(recovery, salt), iv);
  c.setAAD(Buffer.from('vesper-recovery-v1'));
  const wrapped = Buffer.concat([c.update(master), c.final()]);
  return {
    version: 1, salt: salt.toString('base64'), iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'),
    wrapped: wrapped.toString('base64'), createdAt: Date.now(),
  };
}

export function unwrapWithRecovery(file: RecoveryFile, recovery: string): Buffer {
  const d = crypto.createDecipheriv('aes-256-gcm', kekFrom(recovery, Buffer.from(file.salt, 'base64')), Buffer.from(file.iv, 'base64'));
  d.setAAD(Buffer.from('vesper-recovery-v1'));
  d.setAuthTag(Buffer.from(file.tag, 'base64'));
  try {
    return Buffer.concat([d.update(Buffer.from(file.wrapped, 'base64')), d.final()]);
  } catch {
    throw new Error('The recovery key is not correct for this installation or backup');
  }
}

export function readRecoveryFile(secretsDir: string): RecoveryFile | null {
  const f = path.join(secretsDir, RECOVERY_FILE);
  return fs.existsSync(f) ? (JSON.parse(fs.readFileSync(f, 'utf8')) as RecoveryFile) : null;
}

export function writeRecoveryFile(secretsDir: string, file: RecoveryFile): void {
  fs.mkdirSync(secretsDir, { recursive: true });
  fs.writeFileSync(path.join(secretsDir, RECOVERY_FILE), JSON.stringify(file, null, 2), { mode: 0o600 });
}

export interface MasterKeyResult {
  key: Buffer;
  /** Set only when the key was created in this call; must be shown to the administrator once. */
  newRecoveryKey?: string;
  provider: KeyProvider;
}

/** Loads the master key, creating it (with a fresh recovery key) on first start. */
export function loadOrCreateMasterKey(provider: KeyProvider, secretsDir: string): MasterKeyResult {
  if (provider.exists()) {
    const key = provider.load();
    if (!readRecoveryFile(secretsDir)) {
      throw new Error(`Master key found but ${path.join(secretsDir, RECOVERY_FILE)} is missing; restore it from a backup.`);
    }
    return { key, provider };
  }
  if (readRecoveryFile(secretsDir)) {
    throw new Error(
      `No master key is available from ${provider.describe()}, but a recovery file exists. ` +
      'Run "npm run cli -- recover-key" with your recovery key to restore the master key on this machine.',
    );
  }
  const key = crypto.randomBytes(32);
  const recovery = formatRecoveryKey(crypto.randomBytes(25));
  writeRecoveryFile(secretsDir, wrapForRecovery(key, recovery));
  provider.store(key);
  return { key, newRecoveryKey: recovery, provider };
}

export function restoreMasterKeyFromRecovery(provider: KeyProvider, secretsDir: string, recovery: string): void {
  const file = readRecoveryFile(secretsDir);
  if (!file) throw new Error('No recovery file found');
  provider.store(unwrapWithRecovery(file, recovery));
}
