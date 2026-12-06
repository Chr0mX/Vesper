import fs from 'node:fs';
import path from 'node:path';

export type TlsMode = 'none' | 'local-ca' | 'files';
export type KeyProviderKind = 'auto' | 'file' | 'dpapi' | 'env';

export interface VesperConfig {
  /** Root of all persistent data. Every other directory defaults to a child of it. */
  dataDir: string;
  paths: {
    uploads: string;
    ipas: string;
    signed: string;
    certificates: string;
    profiles: string;
    tweaks: string;
    temp: string;
    database: string;
    logs: string;
    backups: string;
    secrets: string;
  };
  server: {
    host: string;
    httpPort: number;
    httpsPort: number;
    /** Public HTTPS origin used for install links, e.g. https://vesper.example.com:8443. Empty = derive from the request. */
    publicBaseUrl: string;
    trustProxy: boolean;
  };
  tls: {
    mode: TlsMode;
    certFile: string;
    keyFile: string;
    /** Extra DNS names or IPs placed in the local CA server certificate. */
    extraNames: string[];
  };
  security: {
    keyProvider: KeyProviderKind;
    sessionIdleDays: number;
    sessionMaxDays: number;
    loginMaxFailures: number;
    loginLockMinutes: number;
  };
  limits: {
    maxUploadMB: number;
    maxExtractedMB: number;
    maxArchiveEntries: number;
    chunkSizeMB: number;
    jobConcurrency: number;
    jobTimeoutMinutes: number;
  };
  retention: {
    signedDays: number;
    uploadsDays: number;
    tempHours: number;
    incompleteUploadHours: number;
    jobLogDays: number;
  };
  push: {
    subject: string;
  };
}

const DEFAULT_DATA_DIR = process.env.VESPER_DATA_DIR || path.resolve(process.cwd(), 'data');

export function defaultConfig(dataDir = DEFAULT_DATA_DIR): VesperConfig {
  return {
    dataDir,
    paths: {
      uploads: '', ipas: '', signed: '', certificates: '', profiles: '', tweaks: '',
      temp: '', database: '', logs: '', backups: '', secrets: '',
    },
    server: { host: '0.0.0.0', httpPort: 8080, httpsPort: 8443, publicBaseUrl: '', trustProxy: false },
    tls: { mode: 'local-ca', certFile: '', keyFile: '', extraNames: [] },
    security: { keyProvider: 'auto', sessionIdleDays: 7, sessionMaxDays: 30, loginMaxFailures: 5, loginLockMinutes: 15 },
    limits: { maxUploadMB: 4096, maxExtractedMB: 12288, maxArchiveEntries: 200000, chunkSizeMB: 8, jobConcurrency: 2, jobTimeoutMinutes: 30 },
    retention: { signedDays: 14, uploadsDays: 0, tempHours: 6, incompleteUploadHours: 48, jobLogDays: 180 },
    push: { subject: 'mailto:admin@vesper.invalid' },
  };
}

/** Fills empty path entries with children of dataDir and makes every path absolute. */
export function resolvePaths(cfg: VesperConfig): VesperConfig {
  const base = path.resolve(cfg.dataDir);
  const children: Record<keyof VesperConfig['paths'], string> = {
    uploads: 'uploads', ipas: 'ipas', signed: 'signed', certificates: 'certificates', profiles: 'profiles',
    tweaks: 'tweaks', temp: 'tmp', database: 'db', logs: 'logs', backups: 'backups', secrets: 'secrets',
  };
  const paths = { ...cfg.paths };
  for (const key of Object.keys(children) as (keyof VesperConfig['paths'])[]) {
    paths[key] = paths[key] ? path.resolve(paths[key]) : path.join(base, children[key]);
  }
  return { ...cfg, dataDir: base, paths };
}

function deepMerge<T>(target: T, source: unknown): T {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return target;
  const out: any = Array.isArray(target) ? [...(target as any)] : { ...(target as any) };
  for (const [k, v] of Object.entries(source as Record<string, unknown>)) {
    if (!(k in out)) continue; // unknown keys are ignored rather than trusted
    const cur = out[k];
    if (cur && typeof cur === 'object' && !Array.isArray(cur)) out[k] = deepMerge(cur, v);
    else if (Array.isArray(cur)) out[k] = Array.isArray(v) ? v.filter((x) => typeof x === 'string') : cur;
    else if (typeof v === typeof cur) out[k] = v;
  }
  return out;
}

export function configFilePath(): string {
  return process.env.VESPER_CONFIG || path.join(DEFAULT_DATA_DIR, 'vesper.config.json');
}

export function validateConfig(cfg: VesperConfig): string[] {
  const errors: string[] = [];
  const port = (p: number) => Number.isInteger(p) && p > 0 && p < 65536;
  if (!port(cfg.server.httpPort)) errors.push('server.httpPort must be 1-65535');
  if (!port(cfg.server.httpsPort)) errors.push('server.httpsPort must be 1-65535');
  if (cfg.tls.mode !== 'none' && cfg.server.httpPort === cfg.server.httpsPort) errors.push('HTTP and HTTPS ports must differ');
  if (!['none', 'local-ca', 'files'].includes(cfg.tls.mode)) errors.push('tls.mode must be none, local-ca or files');
  if (cfg.tls.mode === 'files' && (!cfg.tls.certFile || !cfg.tls.keyFile)) errors.push('tls.certFile and tls.keyFile are required when tls.mode is files');
  if (cfg.server.publicBaseUrl && !/^https:\/\/[^/]+$/.test(cfg.server.publicBaseUrl.replace(/\/$/, ''))) {
    errors.push('server.publicBaseUrl must be an https:// origin without a path');
  }
  if (cfg.limits.jobConcurrency < 1 || cfg.limits.jobConcurrency > 32) errors.push('limits.jobConcurrency must be 1-32');
  if (cfg.limits.chunkSizeMB < 1 || cfg.limits.chunkSizeMB > 64) errors.push('limits.chunkSizeMB must be 1-64');
  if (cfg.limits.maxUploadMB < 1) errors.push('limits.maxUploadMB must be positive');
  return errors;
}

export function loadConfig(file = configFilePath()): VesperConfig {
  let cfg = defaultConfig();
  if (fs.existsSync(file)) {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof raw.dataDir === 'string' && raw.dataDir) cfg.dataDir = raw.dataDir;
    cfg = deepMerge(cfg, raw);
  }
  if (process.env.VESPER_HTTP_PORT) cfg.server.httpPort = Number(process.env.VESPER_HTTP_PORT);
  if (process.env.VESPER_HTTPS_PORT) cfg.server.httpsPort = Number(process.env.VESPER_HTTPS_PORT);
  if (process.env.VESPER_TLS_MODE) cfg.tls.mode = process.env.VESPER_TLS_MODE as TlsMode;
  const resolved = resolvePaths(cfg);
  const errors = validateConfig(resolved);
  if (errors.length) throw new Error(`Invalid configuration in ${file}:\n - ${errors.join('\n - ')}`);
  return resolved;
}

/** Writes only the user-editable configuration (not derived defaults for empty paths). */
export function saveConfig(cfg: VesperConfig, file = configFilePath()): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2));
  fs.renameSync(tmp, file);
}

export function ensureDirectories(cfg: VesperConfig): void {
  for (const dir of Object.values(cfg.paths)) fs.mkdirSync(dir, { recursive: true });
}
