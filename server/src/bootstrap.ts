import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AppContext } from './context.js';
import { ensureDirectories, type VesperConfig } from './config.js';
import { Db, now } from './db.js';
import { Vault } from './security/vault.js';
import { createKeyProvider, loadOrCreateMasterKey } from './security/keys.js';
import { ALL_PERMISSIONS, BUILTIN_ROLES } from './security/permissions.js';
import { AuthService } from './auth.js';
import { CredentialService } from './services/credentials.js';
import { NotificationService } from './services/notify.js';
import { UploadService } from './services/uploads.js';
import { IpaService } from './services/ipas.js';
import { TweakService } from './services/tweaks.js';
import { JobManager } from './jobs/manager.js';
import { TlsService } from './services/tls.js';
import { BackupService } from './services/backup.js';
import { StorageService } from './services/storage.js';
import { AnisetteService } from './apple/anisette.js';
import { AppleAccountService } from './apple/accounts.js';
import { storePendingRecoveryKey } from './routes/auth.js';

const here = path.dirname(fileURLToPath(import.meta.url));

export function readVersion(): string {
  try {
    return (JSON.parse(fs.readFileSync(path.resolve(here, '../package.json'), 'utf8')) as { version: string }).version;
  } catch {
    return '0.0.0';
  }
}

/** Built-in roles exist on every start; the Administrator role always carries every permission. */
export function seedRoles(db: Db) {
  for (const r of BUILTIN_ROLES) {
    const row = db.get('SELECT id FROM roles WHERE name = ?', r.name);
    if (!row) db.run('INSERT INTO roles (name, builtin, permissions, created_at) VALUES (?, 1, ?, ?)', r.name, JSON.stringify(r.permissions), now());
  }
  db.run("UPDATE roles SET permissions = ?, builtin = 1 WHERE name = 'Administrator'", JSON.stringify(ALL_PERMISSIONS));
}

export interface Booted {
  ctx: AppContext;
  master: Buffer;
  firstStart: boolean;
}

export function createContext(cfg: VesperConfig): Booted {
  ensureDirectories(cfg);
  const provider = createKeyProvider(cfg.security.keyProvider, cfg.paths.secrets);
  const mk = loadOrCreateMasterKey(provider, cfg.paths.secrets);
  const db = new Db(path.join(cfg.paths.database, 'vesper.sqlite'));
  seedRoles(db);
  const vault = new Vault(mk.key);

  const ctx = {
    cfg,
    db,
    vault,
    auth: new AuthService(db, cfg),
    version: readVersion(),
    startedAt: Date.now(),
    keyProviderDescription: provider.describe(),
    server: null,
  } as AppContext;
  ctx.credentials = new CredentialService(ctx);
  ctx.notify = new NotificationService(ctx);
  ctx.uploads = new UploadService(ctx);
  ctx.ipas = new IpaService(ctx);
  ctx.tweaks = new TweakService(ctx);
  ctx.jobs = new JobManager(ctx);
  ctx.tls = new TlsService(ctx);
  ctx.backup = new BackupService(ctx, mk.key);
  ctx.storage = new StorageService(ctx);
  ctx.anisette = new AnisetteService(ctx);
  ctx.apple = new AppleAccountService(ctx);

  if (mk.newRecoveryKey) storePendingRecoveryKey(ctx, mk.newRecoveryKey);
  ctx.notify.init();
  ctx.anisette.init();
  ctx.tls.load();
  return { ctx, master: mk.key, firstStart: !!mk.newRecoveryKey };
}
