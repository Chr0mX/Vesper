import type { VesperConfig } from './config.js';
import type { Db } from './db.js';
import type { Vault } from './security/vault.js';
import type { AuthService } from './auth.js';
import type { CredentialService } from './services/credentials.js';
import type { NotificationService } from './services/notify.js';
import type { UploadService } from './services/uploads.js';
import type { IpaService } from './services/ipas.js';
import type { TweakService } from './services/tweaks.js';
import type { JobManager } from './jobs/manager.js';
import type { TlsService } from './services/tls.js';
import type { BackupService } from './services/backup.js';
import type { StorageService } from './services/storage.js';
import type { AnisetteService } from './apple/anisette.js';
import type { AppleAccountService } from './apple/accounts.js';

export interface AppContext {
  cfg: VesperConfig;
  db: Db;
  vault: Vault;
  auth: AuthService;
  credentials: CredentialService;
  notify: NotificationService;
  uploads: UploadService;
  ipas: IpaService;
  tweaks: TweakService;
  jobs: JobManager;
  tls: TlsService;
  backup: BackupService;
  storage: StorageService;
  anisette: AnisetteService;
  apple: AppleAccountService;
  version: string;
  startedAt: number;
  keyProviderDescription: string;
  /** The running listener; null in tests and command-line tools, where nothing listens. */
  server: ServerControl | null;
}

export interface ServerControl {
  readonly port: number;
  /** Binds the new port, then closes the old one. Throws if the new port cannot be bound. */
  move(port: number): Promise<void>;
  /** The configuration file the port is saved to. */
  configFile: string;
}

/** Runtime settings stored in the database (editable by administrators without a restart). */
export interface RuntimeSettings {
  installLinkMinutes: number;
  defaultMaxConcurrentJobs: number;
  blockUnknownRevocation: boolean;
  revocationCheckHours: number;
  expiryWarningDays: number;
  defaultStorageQuotaMb: number;
  storageWarningPercent: number;
  backup: { enabled: boolean; intervalHours: number; keep: number; includeIpas: boolean; destination: string };
  /** auto: local when supported, else remote. manual: only manualServerId. */
  anisette: { mode: 'auto' | 'local' | 'remote' | 'manual'; manualServerId: number | null; listUrl: string; refreshHours: number; failover: boolean };
}

/** The SideStore community list of Anisette v3 servers (JSON: {"servers":[{"name","address"}]}); the owner chose it as the default. */
export const DEFAULT_ANISETTE_LIST_URL = 'https://servers.sidestore.io/servers.json';
export const DEFAULT_SETTINGS: RuntimeSettings = {
  installLinkMinutes: 60,
  defaultMaxConcurrentJobs: 2,
  blockUnknownRevocation: false,
  revocationCheckHours: 12,
  expiryWarningDays: 7,
  defaultStorageQuotaMb: 0,
  storageWarningPercent: 90,
  backup: { enabled: false, intervalHours: 24, keep: 7, includeIpas: false, destination: '' },
  anisette: { mode: 'auto', manualServerId: null, listUrl: DEFAULT_ANISETTE_LIST_URL, refreshHours: 24, failover: true },
};

export function getSettings(db: Db): RuntimeSettings {
  const stored = db.getSetting<Partial<RuntimeSettings>>('runtime', {});
  return {
    ...DEFAULT_SETTINGS,
    ...stored,
    backup: { ...DEFAULT_SETTINGS.backup, ...(stored.backup ?? {}) },
    anisette: { ...DEFAULT_SETTINGS.anisette, ...(stored.anisette ?? {}) },
  };
}
