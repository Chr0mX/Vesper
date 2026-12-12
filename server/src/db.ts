import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export type Row = Record<string, any>;

const MIGRATIONS: string[] = [
  `
  CREATE TABLE roles (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    builtin INTEGER NOT NULL DEFAULT 0,
    permissions TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL
  );
  CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    role_id INTEGER NOT NULL REFERENCES roles(id),
    disabled INTEGER NOT NULL DEFAULT 0,
    must_change_password INTEGER NOT NULL DEFAULT 0,
    failed_logins INTEGER NOT NULL DEFAULT 0,
    locked_until INTEGER,
    storage_quota_mb INTEGER,
    max_concurrent_jobs INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_login_at INTEGER
  );
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    csrf_token TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    user_agent TEXT,
    ip TEXT
  );
  CREATE INDEX sessions_user ON sessions(user_id);
  CREATE TABLE login_attempts (
    key TEXT PRIMARY KEY,
    failures INTEGER NOT NULL,
    window_start INTEGER NOT NULL
  );
  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE audit (
    id INTEGER PRIMARY KEY,
    ts INTEGER NOT NULL,
    user_id INTEGER,
    username TEXT,
    action TEXT NOT NULL,
    target_type TEXT,
    target_id TEXT,
    details TEXT,
    ip TEXT
  );
  CREATE INDEX audit_ts ON audit(ts);
  CREATE TABLE certificates (
    id INTEGER PRIMARY KEY,
    owner_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
    scope TEXT NOT NULL CHECK (scope IN ('personal','shared')),
    name TEXT NOT NULL,
    common_name TEXT,
    team_id TEXT,
    team_name TEXT,
    serial TEXT,
    issuer_cn TEXT,
    cert_type TEXT,
    not_before INTEGER,
    not_after INTEGER,
    sha1 TEXT NOT NULL,
    has_private_key INTEGER NOT NULL,
    chain_length INTEGER NOT NULL DEFAULT 0,
    ocsp_url TEXT,
    revocation_status TEXT NOT NULL DEFAULT 'unchecked',
    revocation_checked_at INTEGER,
    revocation_detail TEXT,
    blob_path TEXT NOT NULL,
    created_by INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE profiles (
    id INTEGER PRIMARY KEY,
    owner_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
    scope TEXT NOT NULL CHECK (scope IN ('personal','shared')),
    name TEXT NOT NULL,
    uuid TEXT,
    team_id TEXT,
    team_name TEXT,
    app_id_name TEXT,
    application_identifier TEXT,
    bundle_pattern TEXT,
    profile_type TEXT,
    created INTEGER,
    expires INTEGER,
    devices TEXT NOT NULL DEFAULT '[]',
    provisions_all_devices INTEGER NOT NULL DEFAULT 0,
    entitlements TEXT NOT NULL DEFAULT '{}',
    cert_sha1s TEXT NOT NULL DEFAULT '[]',
    file_path TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    created_by INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE assignments (
    id INTEGER PRIMARY KEY,
    resource_type TEXT NOT NULL CHECK (resource_type IN ('certificate','profile')),
    resource_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    assigned_by INTEGER,
    created_at INTEGER NOT NULL,
    revoked_at INTEGER,
    revoked_by INTEGER
  );
  CREATE INDEX assignments_user ON assignments(user_id);
  CREATE TABLE ipas (
    id INTEGER PRIMARY KEY,
    owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    label TEXT NOT NULL,
    original_name TEXT NOT NULL,
    size INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    path TEXT NOT NULL,
    bundle_id TEXT,
    app_name TEXT,
    version TEXT,
    build TEXT,
    min_os TEXT,
    archs TEXT NOT NULL DEFAULT '[]',
    encrypted INTEGER NOT NULL DEFAULT 0,
    has_watch_app INTEGER NOT NULL DEFAULT 0,
    extension_count INTEGER NOT NULL DEFAULT 0,
    metadata TEXT NOT NULL DEFAULT '{}',
    icon_path TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX ipas_owner ON ipas(owner_id);
  CREATE TABLE tweaks (
    id INTEGER PRIMARY KEY,
    owner_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('deb','dylib','runtime')),
    name TEXT NOT NULL,
    version TEXT,
    original_name TEXT NOT NULL,
    file_path TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    size INTEGER NOT NULL,
    metadata TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL
  );
  CREATE TABLE injection_configs (
    id INTEGER PRIMARY KEY,
    owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    tweak_ids TEXT NOT NULL DEFAULT '[]',
    options TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE jobs (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    batch_id TEXT,
    ipa_id INTEGER,
    certificate_id INTEGER,
    profile_id INTEGER,
    options TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL,
    progress REAL NOT NULL DEFAULT 0,
    error TEXT,
    warnings TEXT NOT NULL DEFAULT '[]',
    report TEXT NOT NULL DEFAULT '{}',
    output_path TEXT,
    output_size INTEGER,
    output_name TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    cancel_requested INTEGER NOT NULL DEFAULT 0,
    device_tested INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    finished_at INTEGER
  );
  CREATE INDEX jobs_user ON jobs(user_id);
  CREATE INDEX jobs_status ON jobs(status);
  CREATE TABLE job_events (
    id INTEGER PRIMARY KEY,
    job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    ts INTEGER NOT NULL,
    level TEXT NOT NULL,
    message TEXT NOT NULL
  );
  CREATE INDEX job_events_job ON job_events(job_id);
  CREATE TABLE uploads (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    filename TEXT NOT NULL,
    size INTEGER NOT NULL,
    received INTEGER NOT NULL DEFAULT 0,
    temp_path TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'receiving',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE install_tokens (
    token_hash TEXT PRIMARY KEY,
    job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    manifest_fetched_at INTEGER,
    ipa_fetched_at INTEGER
  );
  CREATE TABLE push_subscriptions (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    endpoint TEXT NOT NULL UNIQUE,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE anisette_servers (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    url TEXT NOT NULL UNIQUE,
    source TEXT NOT NULL CHECK (source IN ('list','manual')),
    enabled INTEGER NOT NULL DEFAULT 1,
    health TEXT NOT NULL DEFAULT 'unknown',
    latency_ms INTEGER,
    last_check_at INTEGER,
    last_success_at INTEGER,
    last_error TEXT,
    client_info TEXT,
    user_agent TEXT
  );
  CREATE TABLE anisette_identities (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider TEXT NOT NULL,
    server_url TEXT,
    secret TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
  );
  CREATE TABLE anisette_events (
    id INTEGER PRIMARY KEY,
    ts INTEGER NOT NULL,
    kind TEXT NOT NULL,
    server_url TEXT,
    message TEXT NOT NULL
  );
  CREATE TABLE apple_accounts (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    apple_id TEXT NOT NULL,
    status TEXT NOT NULL,
    secret TEXT,
    team_id TEXT,
    team_name TEXT,
    team_type TEXT,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (user_id, apple_id)
  );
  CREATE TABLE backups (
    id INTEGER PRIMARY KEY,
    path TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    created_by INTEGER,
    kind TEXT NOT NULL,
    verified_at INTEGER,
    verify_result TEXT
  );
  `,
  `
  CREATE TABLE notifications (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    ts INTEGER NOT NULL,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    link TEXT,
    read_at INTEGER
  );
  CREATE INDEX notifications_user ON notifications(user_id, ts);
  ALTER TABLE jobs ADD COLUMN stage TEXT;
  ALTER TABLE jobs ADD COLUMN output_sha256 TEXT;
  ALTER TABLE certificates ADD COLUMN issuer_der TEXT;
  ALTER TABLE tweaks ADD COLUMN compatible INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE ipas ADD COLUMN executable TEXT;
  ALTER TABLE apple_accounts ADD COLUMN anisette_identity_id INTEGER;
  `,
  // Reading a device's UDID through an iOS "Profile Service" profile (routes/udid.ts).
  `
  CREATE TABLE udid_requests (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    received_at INTEGER,
    udid TEXT,
    product TEXT,
    version TEXT
  );
  `,
  `
  ALTER TABLE udid_requests ADD COLUMN imei TEXT;
  ALTER TABLE udid_requests ADD COLUMN iccid TEXT;
  ALTER TABLE udid_requests ADD COLUMN serial TEXT;
  `,
];

export class Db {
  readonly raw: DatabaseSync;

  constructor(file: string) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.raw = new DatabaseSync(file);
    this.raw.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    this.migrate();
  }

  private migrate() {
    this.raw.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
    const row = this.raw.prepare('SELECT version FROM schema_version').get() as Row | undefined;
    let version = row ? Number(row.version) : 0;
    if (!row) this.raw.prepare('INSERT INTO schema_version (version) VALUES (0)').run();
    while (version < MIGRATIONS.length) {
      this.tx(() => {
        this.raw.exec(MIGRATIONS[version]);
        version += 1;
        this.raw.prepare('UPDATE schema_version SET version = ?').run(version);
      });
    }
  }

  get<T = Row>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.raw.prepare(sql).get(...params) as T | undefined;
  }

  all<T = Row>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.raw.prepare(sql).all(...params) as T[];
  }

  /** First column of the first row as a number (0 when there is no row). */
  scalar(sql: string, ...params: SQLInputValue[]): number {
    const row = this.raw.prepare(sql).get(...params) as Row | undefined;
    return row ? Number(Object.values(row)[0] ?? 0) : 0;
  }

  run(sql: string, ...params: SQLInputValue[]): { changes: number; lastInsertRowid: number } {
    const r = this.raw.prepare(sql).run(...params);
    return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
  }

  tx<T>(fn: () => T): T {
    this.raw.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.raw.exec('COMMIT');
      return out;
    } catch (e) {
      this.raw.exec('ROLLBACK');
      throw e;
    }
  }

  getSetting<T>(key: string, fallback: T): T {
    const row = this.get('SELECT value FROM settings WHERE key = ?', key);
    return row ? (JSON.parse(row.value) as T) : fallback;
  }

  setSetting(key: string, value: unknown): void {
    this.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, JSON.stringify(value));
  }

  /** Consistent snapshot for backups. */
  backupTo(file: string): void {
    if (fs.existsSync(file)) fs.rmSync(file);
    this.raw.prepare('VACUUM INTO ?').run(file);
  }

  close(): void {
    this.raw.close();
  }
}

export const now = () => Date.now();
