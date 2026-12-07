// Shapes returned by the Vesper server API (server/src/routes and the services' view functions).

export type Permission =
  | 'ipa.upload'
  | 'sign.personal'
  | 'sign.assigned'
  | 'credentials.personal'
  | 'tweak.use'
  | 'tweak.upload'
  | 'customize.use'
  | 'appleid.use'
  | 'admin.users'
  | 'admin.roles'
  | 'admin.credentials'
  | 'admin.assignments'
  | 'admin.jobs'
  | 'admin.audit'
  | 'admin.storage'
  | 'admin.settings'
  | 'admin.anisette'
  | 'admin.backup'
  | 'admin.tweaks'
  | 'admin.diagnostics';

export interface Me {
  user: {
    id: number;
    username: string;
    role: string;
    permissions: Permission[];
    mustChangePassword: boolean;
    storageQuotaMb: number | null;
    maxConcurrentJobs: number | null;
  };
  csrfToken: string;
  unreadNotifications: number;
}

export interface TlsStatus {
  mode: string;
  enabled: boolean;
  names: string[];
  caFingerprint: string | null;
  serverNotAfter: string | null;
  note: string;
}

export interface SetupState {
  needsSetup: boolean;
  recoveryKeyPending: boolean;
  tls: TlsStatus;
}

export type UploadKind = 'ipa' | 'deb' | 'dylib' | 'runtime' | 'p12' | 'profile' | 'icon' | 'credbundle';

export interface UploadView {
  id: string;
  kind: UploadKind;
  filename: string;
  size: number;
  received: number;
  status: string;
  createdAt: number;
  updatedAt: number;
  chunkSize?: number;
}

export interface Ipa {
  id: number;
  ownerId: number;
  label: string;
  originalName: string;
  size: number;
  sha256: string;
  bundleId: string | null;
  appName: string | null;
  version: string | null;
  build: string | null;
  minOs: string | null;
  archs: string[];
  encrypted: boolean;
  hasWatchApp: boolean;
  extensionCount: number;
  hasIcon: boolean;
  createdAt: number;
  executable: string | null;
  warnings: string[];
  username?: string;
}

export interface IpaHistoryItem {
  id: number;
  status: JobStatus;
  created_at: number;
  finished_at: number | null;
  output_name: string | null;
  error: string | null;
}

export interface Revocation {
  status: string | null;
  checkedAt: number | null;
  detail: string | null;
}

export interface Certificate {
  id: number;
  scope: 'personal' | 'shared';
  ownerId: number | null;
  name: string;
  commonName: string | null;
  teamId: string | null;
  teamName: string | null;
  serial: string | null;
  issuer: string | null;
  type: string | null;
  notBefore: number | null;
  notAfter: number | null;
  sha1: string;
  hasPrivateKey: boolean;
  chainLength: number;
  revocation: Revocation;
  expired: boolean;
  createdAt: number;
  assigned?: boolean;
  usableForSigning?: boolean;
}

export interface Profile {
  id: number;
  scope: 'personal' | 'shared';
  ownerId: number | null;
  name: string;
  uuid: string;
  teamId: string | null;
  teamName: string | null;
  appIdName: string | null;
  applicationIdentifier: string | null;
  bundlePattern: string | null;
  type: string | null;
  created: number | null;
  expires: number | null;
  expired: boolean;
  devices: string[];
  provisionsAllDevices: boolean;
  entitlements: Record<string, unknown>;
  certificateSha1s: string[];
  createdAt: number;
  assigned?: boolean;
  usableForSigning?: boolean;
}

export interface PairCheck {
  problems: string[];
  warnings: string[];
}

export interface MachOComponent {
  path: string;
  name: string;
  role: 'tweak' | 'library' | 'framework' | 'other';
  archs: string[];
  fileType: 'dylib' | 'bundle' | 'executable' | 'other';
  installName: string | null;
  dependencies: { name: string; weak: boolean; class: string }[];
  filter: { bundles: string[]; executables: string[]; classes: string[] } | null;
  signed: boolean;
}

export interface PackageAnalysis {
  kind: 'deb' | 'dylib';
  identifier: string;
  name: string;
  version: string;
  architecture: string;
  maintainer: string;
  description: string;
  depends: string[];
  control: Record<string, string>;
  rootless: boolean;
  scheme: 'rootful' | 'rootless' | 'roothide' | 'unknown';
  maintainerScripts: string[];
  files: { path: string; size: number; type: string }[];
  components: MachOComponent[];
  frameworks: string[];
  resourceBundles: string[];
  ignored: { path: string; reason: string }[];
  needsHookingRuntime: boolean;
  hookingRuntimeProvider: string | null;
  compatible: boolean;
  problems: string[];
  warnings: string[];
  dataCompression: string;
  runtimeProvider?: string;
}

export interface Tweak {
  id: number;
  ownerId: number | null;
  kind: 'deb' | 'dylib' | 'runtime';
  name: string;
  version: string | null;
  originalName: string;
  size: number;
  sha256: string;
  compatible: boolean;
  analysis: PackageAnalysis;
  createdAt: number;
}

export interface InjectionConfig {
  id: number;
  name: string;
  tweakIds: number[];
  options: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export type JobStatus =
  | 'queued'
  | 'preparing'
  | 'inspecting'
  | 'validating'
  | 'injecting'
  | 'customizing'
  | 'signing'
  | 'verifying'
  | 'packaging'
  | 'completed'
  | 'failed'
  | 'cancelled';

export const ACTIVE_STATUSES: JobStatus[] = ['preparing', 'inspecting', 'validating', 'injecting', 'customizing', 'signing', 'verifying', 'packaging'];
export const FINAL_STATUSES: JobStatus[] = ['completed', 'failed', 'cancelled'];
export const PIPELINE: JobStatus[] = ['queued', ...ACTIVE_STATUSES, 'completed'];

export interface CustomizeOptions {
  displayName?: string;
  bundleId?: string;
  updateNestedIds?: boolean;
  version?: string;
  build?: string;
  removeUrlSchemes?: boolean;
  fileSharing?: boolean;
  removeSupportedDevices?: boolean;
  removeWatchApps?: boolean;
  removeExtensions?: string[];
  confirmRemovals?: boolean;
  plistSet?: Record<string, string | number | boolean>;
  plistDelete?: string[];
}

export interface JobOptions {
  customize?: CustomizeOptions;
  tweakIds?: number[];
  injectWeak?: boolean;
  resolveWildcardAppId?: boolean;
  removeEntitlements?: string[];
  dropUncoveredExtensions?: boolean;
  hashMode?: 'auto' | 'sha256' | 'dual';
  deviceUdid?: string;
  outputName?: string;
  profileIds?: number[];
}

export interface JobReport {
  app: { name: string; bundleId: string; originalBundleId: string; version: string; build: string; minOs: string; archs: string[] } | null;
  outcome: { packaged: boolean; signed: boolean; verified: boolean; deviceTested: false };
  customize: { changes: string[]; warnings: string[]; newBundleId: string } | null;
  injection: { injected: string[]; installed: string[]; rewrites: string[]; warnings: string[] } | null;
  signing: { signedBinaries: string[]; bundles: { path: string; bundleId: string; profile: string | null; entitlementChanges: string[] }[]; warnings: string[]; hashMode: string } | null;
  verification: { ok: boolean; errors: string[]; warnings: string[]; checkedBinaries: number; checkedBundles: number; signerSha1: string | null } | null;
  output: { size: number; sha256: string } | null;
  warnings: string[];
  timings: Record<string, number>;
}

export interface Job {
  id: number;
  userId: number;
  username?: string;
  batchId: string | null;
  ipaId: number;
  ipaLabel?: string;
  certificateId: number;
  profileId: number;
  options: JobOptions;
  status: JobStatus;
  stage: string | null;
  progress: number;
  error: string | null;
  warnings: string[];
  report: Partial<JobReport>;
  outputName: string | null;
  outputSize: number | null;
  outputSha256: string | null;
  hasOutput: boolean;
  attempts: number;
  cancelRequested: boolean;
  deviceTested: boolean;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface JobDetail extends Job {
  events: { ts: number; level: 'info' | 'warn' | 'error'; message: string }[];
}

export interface Dashboard {
  ipas: number;
  signed: number;
  activeJobs: number;
  queuedJobs: number;
  failedJobs: number;
  certificates: number;
  usableCertificates: number;
  expiringCertificates: { id: number; name: string; notAfter: number }[];
  expiringProfiles: { id: number; name: string; expires: number }[];
  storage: { bytes: number; quotaBytes: number };
  anisette: { mode: string; healthy: number } | null;
  recentJobs: Job[];
  admin: { running: number; queued: number; users: number; storageWarnings: string[] } | null;
}

export interface NotificationItem {
  id: number;
  ts: number;
  kind: string;
  title: string;
  body: string;
  link: string | null;
  read: boolean;
}

export interface Session {
  id: string;
  current: boolean;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  userAgent: string | null;
  ip: string | null;
}

export interface FreeLimits {
  certificateDays: number;
  newAppIdsPer7Days: number;
  activeApps: number;
  confirmed: boolean;
  note: string;
}

export interface AppleAccount {
  id: number;
  appleId: string;
  status: string;
  teamId: string | null;
  teamName: string | null;
  teamType: string | null;
  tokenExpiresAt: number | null;
  passwordStored: boolean;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
  limits: FreeLimits | null;
  teams?: AppleTeam[];
}

export interface AppleTeam {
  id: string;
  name: string;
  type: 'free' | 'individual' | 'organization' | 'unknown';
}

export interface AppleDevice {
  id: string;
  name: string;
  udid: string;
  deviceClass: string;
}

export interface AppleAppId {
  id: string;
  name: string;
  bundleId: string;
  expirationDate: string | null;
}

export interface AppleCertificate {
  id: string | null;
  name: string | null;
  serialNumber: string | null;
  machineName: string | null;
}

export type AppleLoginResult =
  | { state: 'authenticated'; account: AppleAccount }
  | {
      state: 'needs-code';
      loginId: string;
      method: 'sms' | 'trusted-device';
      phones: { id: number; number: string; lastTwoDigits: string }[];
      phoneId: number | null;
      expiresAt: number;
    };

export interface ProvisionResult {
  certificateId: number;
  profileId: number;
  extensionProfileIds: number[];
  skippedExtensions: string[];
  bundleId: string;
  teamId: string;
  profileExpires: number | null;
  resignBy: number | null;
  appIdsUsed: number;
  limits: FreeLimits | null;
  log: string[];
}

export interface AnisetteServer {
  id: number;
  name: string;
  url: string;
  source: string;
  enabled: boolean;
  health: string;
  latencyMs: number | null;
  lastCheckAt: number | null;
  lastSuccessAt: number | null;
  lastError: string | null;
  clientInfo: string | null;
  userAgent: string | null;
}

export interface AnisetteUserStatus {
  identity: { exists: boolean; provisioned: boolean; provisionedWith: string | null; createdAt: number | null; lastUsedAt: number | null };
  mode: string;
  local: { supported: boolean; detail: string };
  selectedServer: { name: string; health: string; lastSuccessAt: number | null } | null;
  healthyServers: number;
  lastError: string | null;
}

export interface AnisetteAdminStatus {
  mode: string;
  failover: boolean;
  local: { supported: boolean; detail: string };
  provider: string;
  selectedServer: AnisetteServer | null;
  servers: AnisetteServer[];
  healthy: number;
  listUrl: string;
  lastSyncAt: number | null;
  lastSyncError: string | null;
  lastError: { ts: number; message: string; serverUrl: string | null } | null;
  failovers: { ts: number; server_url: string | null; message: string }[];
  events: { id: number; ts: number; kind: string; server_url: string | null; message: string }[];
}

export interface AdminUser {
  id: number;
  username: string;
  roleId: number;
  role: string;
  disabled: boolean;
  mustChangePassword: boolean;
  lockedUntil: number | null;
  storageQuotaMb: number | null;
  maxConcurrentJobs: number | null;
  createdAt: number;
  lastLoginAt: number | null;
  storageBytes: number;
}

export interface Role {
  id: number;
  name: string;
  builtin: boolean;
  permissions: Permission[];
  users: number;
}

export interface Assignment {
  id: number;
  resourceType: 'certificate' | 'profile';
  resourceId: number;
  resourceName: string | null;
  userId: number;
  username: string;
  assignedBy: string | null;
  createdAt: number;
  revokedAt: number | null;
  revokedBy: string | null;
}

export interface AuditEntry {
  id: number;
  ts: number;
  userId: number | null;
  username: string | null;
  action: string;
  targetType: string | null;
  targetId: number | string | null;
  details: unknown;
  ip: string | null;
}

export interface RuntimeSettings {
  installLinkMinutes: number;
  defaultMaxConcurrentJobs: number;
  blockUnknownRevocation: boolean;
  revocationCheckHours: number;
  expiryWarningDays: number;
  defaultStorageQuotaMb: number;
  storageWarningPercent: number;
  backup: { enabled: boolean; intervalHours: number; keep: number; includeIpas: boolean; destination: string };
  anisette: { mode: 'auto' | 'local' | 'remote' | 'manual'; manualServerId: number | null; listUrl: string; refreshHours: number; failover: boolean };
}

export interface AdminSettings {
  runtime: RuntimeSettings;
  config: Record<string, unknown> & { note: string; keyProvider: string };
  /** The port the server listens on now; null when the server cannot report it. */
  listeningPort: number | null;
  proxy: { publicBaseUrl: string; trustedProxies: string[]; seen: { origin: string | null; ip: string; peer: string | null; forwarded: boolean } };
}

export type FirewallResult = 'updated' | 'none' | 'failed' | 'not-windows' | 'unchanged';

export interface StorageUsage {
  dirs: Record<string, { path: string; bytes: number; files: number }>;
  disk: { total: number; free: number } | null;
  users: { id: number; username: string; bytes: number; quotaMb: number }[];
  warnings: string[];
  computedAt: number;
}

export interface Backup {
  id: number;
  path: string;
  file: string;
  size: number;
  createdAt: number;
  createdBy: string;
  kind: string;
  verifiedAt: number | null;
  verifyResult: string | null;
  exists: boolean;
}

export interface Diagnostics {
  version: string;
  node: string;
  platform: string;
  hostname: string;
  cpus: number;
  memory: { rss: number; heapUsed: number; systemFree: number; systemTotal: number };
  uptimeSeconds: number;
  database: { file: string; size: number | null; integrity: string | null };
  keyProvider: string;
  tls: TlsStatus;
  webApp: { root: string; built: boolean };
  jobs: { running: number; counts: Record<string, number> };
  anisette: Omit<AnisetteAdminStatus, 'events'>;
  apple: { accounts: number; active: number; pendingLogins: number };
  push: { enabled: boolean; subscriptions: number };
  counts: Record<string, number>;
  permissions: number;
}
