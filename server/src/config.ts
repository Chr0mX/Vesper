import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
    /** One TCP port for both HTTPS (the app) and plain HTTP (the device trust page, CA download and a redirect). */
    port: number;
    /**
     * Public HTTPS origin used for install links when the request carries no usable host, e.g.
     * https://vesper.example.com. Links normally follow the address the request arrived on
     * (X-Forwarded-Host / Host), so direct LAN access and the public name both work.
     */
    publicBaseUrl: string;
    /** true = believe X-Forwarded-* headers from every client (only behind a proxy that overwrites them). */
    trustProxy: boolean;
    /** Addresses or CIDR ranges of reverse proxies whose X-Forwarded-* headers are believed, e.g. ["192.168.1.10"]. Preferred over trustProxy. */
    trustedProxies: string[];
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

export const DEFAULT_PORT = 1738;
/** The repository root: this file is server/src/config.ts or server/dist/config.js. */
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
/** Data lives in <repository>/data unless VESPER_DATA_DIR says otherwise; .gitignore excludes it. */
const DEFAULT_DATA_DIR = process.env.VESPER_DATA_DIR || path.join(REPO_ROOT, 'data');

export function defaultConfig(dataDir = DEFAULT_DATA_DIR): VesperConfig {
  return {
    dataDir,
    paths: {
      uploads: '', ipas: '', signed: '', certificates: '', profiles: '', tweaks: '',
      temp: '', database: '', logs: '', backups: '', secrets: '',
    },
    server: { host: '0.0.0.0', port: DEFAULT_PORT, publicBaseUrl: '', trustProxy: false, trustedProxies: [] },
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
  if (!port(cfg.server.port)) errors.push('server.port must be 1-65535');
  if (!['none', 'local-ca', 'files'].includes(cfg.tls.mode)) errors.push('tls.mode must be none, local-ca or files');
  if (cfg.tls.mode === 'files' && (!cfg.tls.certFile || !cfg.tls.keyFile)) errors.push('tls.certFile and tls.keyFile are required when tls.mode is files');
  if (cfg.server.publicBaseUrl && !/^https:\/\/[^/]+$/.test(cfg.server.publicBaseUrl.replace(/\/$/, ''))) {
    errors.push('server.publicBaseUrl must be an https:// origin without a path');
  }
  for (const p of cfg.server.trustedProxies) {
    const [addr, bits, extra] = p.split('/');
    const family = net.isIP(addr);
    const maxBits = family === 6 ? 128 : 32;
    if (!family || extra !== undefined || (bits !== undefined && !(/^\d{1,3}$/.test(bits) && Number(bits) <= maxBits))) {
      errors.push(`server.trustedProxies: "${p}" is not an IP address or CIDR range`);
    }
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
  if (process.env.VESPER_PORT) cfg.server.port = Number(process.env.VESPER_PORT);
  if (process.env.VESPER_PUBLIC_URL) cfg.server.publicBaseUrl = process.env.VESPER_PUBLIC_URL.trim();
  if (process.env.VESPER_TRUSTED_PROXIES) cfg.server.trustedProxies = process.env.VESPER_TRUSTED_PROXIES.split(',').map((s) => s.trim()).filter(Boolean);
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

/**
 * Changes only server.port in the configuration file, keeping every other value as written.
 * Creates the file with the defaults when there is none.
 */
export function setConfiguredPort(port: number, file = configFilePath()): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('The port must be a whole number from 1 to 65535');
  updateServerConfig({ port }, file);
}

/** Value for Fastify's trustProxy option: the listed proxies if any, otherwise the on/off switch. */
export function fastifyTrustProxy(cfg: VesperConfig): boolean | string[] {
  return cfg.server.trustedProxies.length ? cfg.server.trustedProxies : cfg.server.trustProxy;
}

/** Changes only the given server.* keys in the configuration file, keeping every other value as written. */
export function updateServerConfig(patch: Partial<VesperConfig['server']>, file = configFilePath()): void {
  let raw: Record<string, any> = {};
  if (fs.existsSync(file)) raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  else {
    raw = defaultConfig() as unknown as Record<string, any>;
    delete raw.dataDir;
  }
  raw.server = { ...(raw.server ?? {}), ...patch };
  delete raw.server.httpPort;
  delete raw.server.httpsPort;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(raw, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

export function ensureDirectories(cfg: VesperConfig): void {
  for (const dir of Object.values(cfg.paths)) fs.mkdirSync(dir, { recursive: true });
}
