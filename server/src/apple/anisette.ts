import crypto from 'node:crypto';
import WebSocket from 'ws';
import type { AppContext } from '../context.js';
import { getSettings } from '../context.js';
import { now, type Row } from '../db.js';
import { badRequest, notFound } from '../http/errors.js';
import { buildXmlPlist, isDict, parsePlistDict, type PlistDict } from '../util/plist.js';
import { NetError, request, requestJson } from './http.js';

/**
 * Anisette service (spec section 11).
 *
 * Remote provider: the Anisette v3 protocol as implemented by omnisette's remote_anisette_v3.rs and
 * served by anisette-v3-server. The per-user identity (16-byte identifier + adi.pb) is kept here,
 * encrypted, so a v3 server holds no state about our users.
 *
 * Local provider: no Windows-native implementation exists in this build. It is reported as
 * unsupported rather than emulated. Running anisette-v3-server locally (Docker or WSL) and adding
 * it as a server at http://localhost:6969 gives the same independence from third parties.
 *
 * Implemented from the references above; not yet exercised against Apple from this codebase.
 */

const IDENTITY_PURPOSE = 'anisette-identity';
const GSA_LOOKUP = 'https://gsa.apple.com/grandslam/GsService2/lookup';
const CLIENT_INFO_TTL = 6 * 3600_000;

export interface AnisetteHeaders {
  machineId: string;
  oneTimePassword: string;
  routingInfo: string;
  localUserId: string;
  deviceId: string;
  clientInfo: string;
  userAgent: string;
  serial: string;
  serverUrl: string;
  date: Date;
}

interface Identity {
  identifier: string; // base64 of 16 random bytes
  adiPb: string | null; // base64
  provisionedWith: string | null;
}

interface ClientInfo {
  clientInfo: string;
  userAgent: string;
  fetchedAt: number;
}

export class AnisetteError extends Error {
  constructor(message: string, readonly kind: 'unavailable' | 'not-provisioned' | 'invalid-response' | 'provisioning' | 'unsupported' | 'timeout' | 'http-503') {
    super(message);
  }
}

function normalizeUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw badRequest('Enter a full server address such as https://anisette.example.com or http://localhost:6969');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw badRequest('Anisette servers must use http or https');
  if (u.username || u.password) throw badRequest('Do not put credentials in the server address');
  if (u.search || u.hash) throw badRequest('The server address must not contain a query or fragment');
  return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`;
}

/** Validates /v3/client_info. The values are used verbatim in Apple requests, so they are checked strictly. */
export function parseClientInfo(data: unknown): { clientInfo: string; userAgent: string } {
  if (!data || typeof data !== 'object') throw new AnisetteError('client_info is not a JSON object', 'invalid-response');
  const d = data as Record<string, unknown>;
  const ci = d.client_info;
  const ua = d.user_agent;
  if (typeof ci !== 'string' || typeof ua !== 'string') throw new AnisetteError('client_info lacks client_info or user_agent', 'invalid-response');
  if (!/^<[^<>\r\n]{1,80}> <[^<>\r\n]{1,80}> <[^<>\r\n]{1,120}>$/.test(ci)) throw new AnisetteError(`Unexpected Client-Info format: ${ci.slice(0, 120)}`, 'invalid-response');
  if (!ua || ua.length > 200 || /[\r\n]/.test(ua)) throw new AnisetteError('User-Agent from the server is empty or malformed', 'invalid-response');
  return { clientInfo: ci, userAgent: ua };
}

/**
 * Remote server lists. No public list format is fixed by a specification, so this accepts the simple
 * shapes in use: an array of URLs, an array of {name?, address|url}, or {servers: [...]} of either.
 */
export function parseServerList(data: unknown): { name: string; url: string }[] {
  const arr = Array.isArray(data) ? data : data && typeof data === 'object' && Array.isArray((data as any).servers) ? (data as any).servers : null;
  if (!arr) throw badRequest('The server list must be a JSON array or an object with a "servers" array');
  const out: { name: string; url: string }[] = [];
  for (const item of arr.slice(0, 100)) {
    const raw = typeof item === 'string' ? item : item && typeof item === 'object' ? (item.address ?? item.url) : null;
    if (typeof raw !== 'string') continue;
    let url: string;
    try {
      url = normalizeUrl(raw);
    } catch {
      continue;
    }
    const name = typeof item === 'object' && typeof item.name === 'string' ? item.name.slice(0, 80) : new URL(url).host;
    if (!out.some((o) => o.url === url)) out.push({ name, url });
  }
  return out;
}

export function md_lu(identifier: Buffer): string {
  return crypto.createHash('sha256').update(identifier).digest('hex');
}

export function deviceIdFor(identifier: Buffer): string {
  const h = identifier.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/** Client-Info with the AuthKit component naming Xcode, as icloud-auth sends for Xcode-type requests. */
export function xcodeClientInfo(clientInfo: string): string {
  const parts = clientInfo.match(/<[^>]*>/g);
  if (!parts || parts.length < 3) return clientInfo;
  return `${parts[0]} ${parts[1]} <com.apple.AuthKit/1 (com.apple.dt.Xcode/3594.4.19)>`;
}

function isoSeconds(d: Date) {
  return `${d.toISOString().slice(0, 19)}Z`;
}

export class AnisetteService {
  private clientInfoCache = new Map<string, ClientInfo>();
  private timer: NodeJS.Timeout | null = null;
  private lastSyncAt: number | null = null;
  private lastSyncError: string | null = null;
  private provisioning = new Map<number, Promise<void>>();

  constructor(private ctx: AppContext) {}

  private get db() {
    return this.ctx.db;
  }

  init() {
    if (this.db.scalar('SELECT COUNT(*) FROM anisette_servers') === 0) {
      // omnisette's default v3 server. A third party: disabled until an administrator enables it.
      this.db.run("INSERT INTO anisette_servers (name, url, source, enabled) VALUES (?, ?, 'manual', 0)", 'SideStore (omnisette default)', 'https://ani.sidestore.io');
    }
    for (const r of this.db.all('SELECT url, client_info, user_agent, last_success_at FROM anisette_servers WHERE client_info IS NOT NULL')) {
      this.clientInfoCache.set(r.url, { clientInfo: r.client_info, userAgent: r.user_agent, fetchedAt: r.last_success_at ?? 0 });
    }
    const sync = this.db.getSetting<{ at: number | null; error: string | null }>('anisette.sync', { at: null, error: null });
    this.lastSyncAt = sync.at;
    this.lastSyncError = sync.error;
  }

  startScheduler() {
    const tick = async () => {
      const s = getSettings(this.db).anisette;
      if (s.listUrl && (!this.lastSyncAt || Date.now() - this.lastSyncAt > s.refreshHours * 3600_000)) await this.syncList().catch(() => {});
      await this.checkAll().catch(() => {});
    };
    setTimeout(() => void tick(), 15_000).unref();
    this.timer = setInterval(() => void tick(), 30 * 60_000);
    this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  private event(kind: string, serverUrl: string | null, message: string) {
    this.db.run('INSERT INTO anisette_events (ts, kind, server_url, message) VALUES (?, ?, ?, ?)', now(), kind, serverUrl, message.slice(0, 500));
    this.db.run('DELETE FROM anisette_events WHERE id NOT IN (SELECT id FROM anisette_events ORDER BY id DESC LIMIT 500)');
  }

  events(limit = 100) {
    return this.db.all('SELECT * FROM anisette_events ORDER BY id DESC LIMIT ?', Math.min(limit, 500));
  }

  // ------------------------------------------------------------------ servers

  listServers() {
    return this.db.all('SELECT * FROM anisette_servers ORDER BY enabled DESC, name').map(serverView);
  }

  private serverRow(id: number): Row {
    const r = this.db.get('SELECT * FROM anisette_servers WHERE id = ?', id);
    if (!r) throw notFound('Anisette server');
    return r;
  }

  addServer(name: string, url: string) {
    const u = normalizeUrl(url);
    if (this.db.get('SELECT id FROM anisette_servers WHERE url = ?', u)) throw badRequest('This server is already in the list');
    const id = this.db.run("INSERT INTO anisette_servers (name, url, source, enabled) VALUES (?, ?, 'manual', 1)", name || new URL(u).host, u).lastInsertRowid;
    return serverView(this.serverRow(id));
  }

  updateServer(id: number, patch: { name?: string; enabled?: boolean }) {
    this.serverRow(id);
    if (patch.name !== undefined) this.db.run('UPDATE anisette_servers SET name = ? WHERE id = ?', patch.name, id);
    if (patch.enabled !== undefined) this.db.run('UPDATE anisette_servers SET enabled = ? WHERE id = ?', patch.enabled ? 1 : 0, id);
    return serverView(this.serverRow(id));
  }

  deleteServer(id: number) {
    const r = this.serverRow(id);
    this.db.run('DELETE FROM anisette_servers WHERE id = ?', id);
    this.clientInfoCache.delete(r.url);
  }

  async syncList(): Promise<{ added: number; total: number }> {
    const { listUrl } = getSettings(this.db).anisette;
    if (!listUrl) throw badRequest('No server list address is configured');
    try {
      const { status, data } = await requestJson(normalizeUrl(listUrl), { timeoutMs: 15000, maxBytes: 1 << 20 });
      if (status !== 200) throw new Error(`HTTP ${status}`);
      const list = parseServerList(data);
      let added = 0;
      this.db.tx(() => {
        for (const s of list) {
          if (!this.db.get('SELECT id FROM anisette_servers WHERE url = ?', s.url)) {
            this.db.run("INSERT INTO anisette_servers (name, url, source, enabled) VALUES (?, ?, 'list', 1)", s.name, s.url);
            added++;
          }
        }
        // Servers that left the list are disabled, not deleted, so their history stays visible.
        const urls = new Set(list.map((s) => s.url));
        for (const r of this.db.all("SELECT id, url FROM anisette_servers WHERE source = 'list'")) if (!urls.has(r.url)) this.db.run('UPDATE anisette_servers SET enabled = 0 WHERE id = ?', r.id);
      });
      this.lastSyncAt = Date.now();
      this.lastSyncError = null;
      this.event('sync', null, `Server list synchronized: ${list.length} servers, ${added} new`);
      return { added, total: list.length };
    } catch (e) {
      this.lastSyncError = (e as Error).message;
      this.event('sync-failed', null, `Server list synchronization failed: ${(e as Error).message}`);
      throw badRequest(`The server list could not be loaded: ${(e as Error).message}`);
    } finally {
      this.db.setSetting('anisette.sync', { at: this.lastSyncAt, error: this.lastSyncError });
    }
  }

  async checkServer(id: number) {
    const r = this.serverRow(id);
    const started = Date.now();
    try {
      const info = await this.fetchClientInfo(r.url, true);
      this.db.run(
        "UPDATE anisette_servers SET health = 'ok', latency_ms = ?, last_check_at = ?, last_success_at = ?, last_error = NULL, client_info = ?, user_agent = ? WHERE id = ?",
        Date.now() - started, now(), now(), info.clientInfo, info.userAgent, id,
      );
    } catch (e) {
      const msg = (e as Error).message;
      const health = e instanceof NetError && e.kind === 'timeout' ? 'timeout' : e instanceof NetError && e.status === 503 ? 'unavailable' : 'error';
      this.db.run('UPDATE anisette_servers SET health = ?, latency_ms = NULL, last_check_at = ?, last_error = ? WHERE id = ?', health, now(), msg.slice(0, 300), id);
      if (r.health === 'ok') this.event('health', r.url, `Server became unhealthy: ${msg}`);
    }
    return serverView(this.serverRow(id));
  }

  async checkAll() {
    const rows = this.db.all('SELECT id FROM anisette_servers WHERE enabled = 1');
    await Promise.all(rows.map((r) => this.checkServer(r.id)));
    return this.listServers();
  }

  private async fetchClientInfo(url: string, fresh = false): Promise<ClientInfo> {
    const cached = this.clientInfoCache.get(url);
    if (!fresh && cached && Date.now() - cached.fetchedAt < CLIENT_INFO_TTL) return cached;
    let data: unknown;
    try {
      const r = await requestJson(`${url}/v3/client_info`, { timeoutMs: 10000, maxBytes: 64 << 10 });
      if (r.status !== 200) throw new NetError(`HTTP ${r.status}`, 'http', r.status);
      data = r.data;
    } catch (e) {
      // Last known good values are acceptable for a short outage of the info endpoint only.
      if (!fresh && cached) return cached;
      throw e;
    }
    const parsed = parseClientInfo(data);
    if (cached && (cached.clientInfo !== parsed.clientInfo || cached.userAgent !== parsed.userAgent)) {
      this.event('client-info-changed', url, `Client-Info or User-Agent changed (was ${cached.clientInfo} / ${cached.userAgent})`);
    }
    const info = { ...parsed, fetchedAt: Date.now() };
    this.clientInfoCache.set(url, info);
    return info;
  }

  /** Ordered candidates according to the provider settings. */
  private candidates(): Row[] {
    const s = getSettings(this.db).anisette;
    if (s.mode === 'local') throw new AnisetteError(this.localStatus().detail, 'unsupported');
    if (s.mode === 'manual') {
      const r = s.manualServerId ? this.db.get('SELECT * FROM anisette_servers WHERE id = ?', s.manualServerId) : null;
      if (!r) throw new AnisetteError('Manual server selection is on, but no server is selected', 'unavailable');
      return [r];
    }
    const rows = this.db.all('SELECT * FROM anisette_servers WHERE enabled = 1');
    const rank = (h: string) => (h === 'ok' ? 0 : h === 'unknown' ? 1 : 2);
    rows.sort((a, b) => rank(a.health) - rank(b.health) || (a.latency_ms ?? 1e9) - (b.latency_ms ?? 1e9));
    if (!rows.length) throw new AnisetteError('No Anisette server is enabled. An administrator can add or enable one under Anisette servers.', 'unavailable');
    return s.failover ? rows : rows.slice(0, 1);
  }

  localStatus() {
    return {
      supported: false,
      detail:
        'Local Anisette is not available in this build: there is no verified Windows-native implementation. Run anisette-v3-server locally (Docker or WSL, port 6969) and add http://localhost:6969 as a server instead.',
    };
  }

  // --------------------------------------------------------------- identities

  private loadIdentity(userId: number): { rowId: number; identity: Identity } {
    let row = this.db.get("SELECT * FROM anisette_identities WHERE user_id = ? AND provider = 'remote-v3'", userId);
    if (!row) {
      const identity: Identity = { identifier: crypto.randomBytes(16).toString('base64'), adiPb: null, provisionedWith: null };
      const id = this.db.run(
        "INSERT INTO anisette_identities (user_id, provider, server_url, secret, created_at) VALUES (?, 'remote-v3', NULL, ?, ?)",
        userId, this.ctx.vault.encryptJson(identity, IDENTITY_PURPOSE), now(),
      ).lastInsertRowid;
      row = this.db.get('SELECT * FROM anisette_identities WHERE id = ?', id)!;
    }
    return { rowId: row.id, identity: this.ctx.vault.decryptJson<Identity>(row.secret, IDENTITY_PURPOSE) };
  }

  private saveIdentity(rowId: number, identity: Identity) {
    this.db.run('UPDATE anisette_identities SET secret = ?, server_url = ?, last_used_at = ? WHERE id = ?', this.ctx.vault.encryptJson(identity, IDENTITY_PURPOSE), identity.provisionedWith, now(), rowId);
  }

  identityInfo(userId: number) {
    const row = this.db.get("SELECT * FROM anisette_identities WHERE user_id = ? AND provider = 'remote-v3'", userId);
    if (!row) return { exists: false, provisioned: false, provisionedWith: null, createdAt: null, lastUsedAt: null };
    const identity = this.ctx.vault.decryptJson<Identity>(row.secret, IDENTITY_PURPOSE);
    return { exists: true, provisioned: !!identity.adiPb, provisionedWith: identity.provisionedWith, createdAt: row.created_at, lastUsedAt: row.last_used_at };
  }

  /** Discards a user's identity. Apple will see a new device the next time. */
  resetIdentity(userId: number) {
    this.db.run('DELETE FROM anisette_identities WHERE user_id = ?', userId);
  }

  // ------------------------------------------------------------- provisioning

  private appleProvisioningHeaders(info: ClientInfo, identifier: Buffer): Record<string, string> {
    return {
      'X-Mme-Client-Info': info.clientInfo,
      'User-Agent': info.userAgent,
      'Content-Type': 'text/x-xml-plist',
      'X-Apple-I-MD-LU': md_lu(identifier),
      'X-Mme-Device-Id': deviceIdFor(identifier),
      'X-Apple-I-Client-Time': isoSeconds(new Date()),
      'X-Apple-I-TimeZone': 'UTC',
      'X-Apple-Locale': 'en_US',
    };
  }

  private async provision(serverUrl: string, identity: Identity): Promise<string> {
    const info = await this.fetchClientInfo(serverUrl);
    const identifier = Buffer.from(identity.identifier, 'base64');
    const lookup = await request(GSA_LOOKUP, { headers: this.appleProvisioningHeaders(info, identifier), timeoutMs: 20000 });
    if (lookup.status !== 200) throw new AnisetteError(`Apple's provisioning lookup answered HTTP ${lookup.status}`, 'provisioning');
    const urls = parsePlistDict(lookup.body).urls;
    if (!isDict(urls) || typeof urls.midStartProvisioning !== 'string' || typeof urls.midFinishProvisioning !== 'string') {
      throw new AnisetteError("Apple's provisioning lookup did not return the provisioning addresses", 'provisioning');
    }
    const startUrl = urls.midStartProvisioning;
    const finishUrl = urls.midFinishProvisioning;
    for (const u of [startUrl, finishUrl]) if (!/^https:\/\/[a-z0-9.-]+\.apple\.com\//i.test(u)) throw new AnisetteError(`Unexpected provisioning address ${u}`, 'provisioning');

    const appleCall = async (url: string, req: PlistDict) => {
      const body = buildXmlPlist({ Header: {}, Request: req });
      const r = await request(url, { method: 'POST', headers: this.appleProvisioningHeaders(info, identifier), body, timeoutMs: 20000 });
      if (r.status !== 200) throw new AnisetteError(`Apple provisioning answered HTTP ${r.status}`, 'provisioning');
      const resp = parsePlistDict(r.body).Response;
      if (!isDict(resp)) throw new AnisetteError('Apple provisioning answered without a Response dictionary', 'provisioning');
      return resp;
    };

    const wsUrl = `${serverUrl.replace(/^http/, 'ws')}/v3/provisioning_session`;
    return new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(wsUrl, { handshakeTimeout: 15000 });
      let settled = false;
      const done = (err: Error | null, value?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ws.close();
        if (err) reject(err);
        else resolve(value!);
      };
      const timer = setTimeout(() => done(new AnisetteError('Provisioning did not finish within 60 s', 'timeout')), 60000);
      ws.on('error', (e) => done(new AnisetteError(`Provisioning connection failed: ${e.message}`, 'provisioning')));
      ws.on('close', () => done(new AnisetteError('The Anisette server closed the provisioning session early', 'provisioning')));
      ws.on('message', async (raw) => {
        try {
          const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
          switch (msg.result) {
            case 'GiveIdentifier':
              ws.send(JSON.stringify({ identifier: identity.identifier }));
              break;
            case 'GiveStartProvisioningData': {
              const resp = await appleCall(startUrl, {});
              if (typeof resp.spim !== 'string') throw new AnisetteError('Apple did not return spim', 'provisioning');
              ws.send(JSON.stringify({ spim: resp.spim }));
              break;
            }
            case 'GiveEndProvisioningData': {
              if (typeof msg.cpim !== 'string') throw new AnisetteError('The server sent no cpim', 'invalid-response');
              const resp = await appleCall(finishUrl, { cpim: msg.cpim });
              if (typeof resp.ptm !== 'string' || typeof resp.tk !== 'string') throw new AnisetteError('Apple did not return ptm/tk', 'provisioning');
              ws.send(JSON.stringify({ ptm: resp.ptm, tk: resp.tk }));
              break;
            }
            case 'ProvisioningSuccess':
              if (typeof msg.adi_pb !== 'string' || !msg.adi_pb) throw new AnisetteError('The server sent no adi_pb', 'invalid-response');
              done(null, msg.adi_pb);
              break;
            case 'Timeout':
              throw new AnisetteError('The Anisette server timed out during provisioning', 'timeout');
            case 'InvalidIdentifier':
            case 'NonStandardIdentifier':
              throw new AnisetteError(`The Anisette server rejected the identifier (${msg.result})`, 'provisioning');
            default:
              throw new AnisetteError(`Unexpected provisioning message: ${String(msg.result ?? '').slice(0, 60)}${typeof msg.message === 'string' ? ` – ${msg.message.slice(0, 200)}` : ''}`, 'provisioning');
          }
        } catch (e) {
          done(e as Error);
        }
      });
    });
  }

  private async headersFrom(serverUrl: string, userId: number): Promise<AnisetteHeaders> {
    const { rowId, identity } = this.loadIdentity(userId);
    const ensureProvisioned = async () => {
      if (identity.adiPb) return;
      // One provisioning per user at a time.
      let p = this.provisioning.get(userId);
      if (!p) {
        p = (async () => {
          identity.adiPb = await this.provision(serverUrl, identity);
          identity.provisionedWith = serverUrl;
          this.saveIdentity(rowId, identity);
          this.event('provisioned', serverUrl, `Identity provisioned for user ${userId}`);
        })().finally(() => this.provisioning.delete(userId));
        this.provisioning.set(userId, p);
      }
      await p;
      Object.assign(identity, this.loadIdentity(userId).identity);
    };
    await ensureProvisioned();
    const info = await this.fetchClientInfo(serverUrl);
    const get = async () => {
      const r = await requestJson<Record<string, unknown>>(`${serverUrl}/v3/get_headers`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ identifier: identity.identifier, adi_pb: identity.adiPb }), timeoutMs: 15000, maxBytes: 64 << 10,
      });
      return r.data;
    };
    let data = await get();
    if (data.result === 'GetHeadersError' && String(data.message ?? '').includes('-45061')) {
      this.event('reprovision', serverUrl, `Identity for user ${userId} is not provisioned on this server (-45061); provisioning again`);
      identity.adiPb = null;
      this.saveIdentity(rowId, identity);
      await ensureProvisioned();
      data = await get();
    }
    if (data.result !== 'Headers') throw new AnisetteError(`get_headers failed: ${String(data.message ?? data.result ?? 'no result').slice(0, 200)}`, 'invalid-response');
    const m = data['X-Apple-I-MD-M'], md = data['X-Apple-I-MD'], rinfo = data['X-Apple-I-MD-RINFO'];
    if (typeof m !== 'string' || typeof md !== 'string' || (typeof rinfo !== 'string' && typeof rinfo !== 'number')) {
      throw new AnisetteError('get_headers returned incomplete headers', 'invalid-response');
    }
    if (!/^[A-Za-z0-9+/=]{8,512}$/.test(m) || !/^[A-Za-z0-9+/=]{8,512}$/.test(md) || !/^\d{1,20}$/.test(String(rinfo))) {
      throw new AnisetteError('get_headers returned values in an unexpected format', 'invalid-response');
    }
    this.db.run('UPDATE anisette_identities SET last_used_at = ? WHERE id = ?', now(), rowId);
    const identifier = Buffer.from(identity.identifier, 'base64');
    return {
      machineId: m, oneTimePassword: md, routingInfo: String(rinfo), localUserId: md_lu(identifier), deviceId: deviceIdFor(identifier),
      clientInfo: info.clientInfo, userAgent: info.userAgent, serial: '0', serverUrl, date: new Date(),
    };
  }

  /** Fresh Anisette data for one user's isolated identity, with failover across healthy servers. */
  async getHeaders(userId: number): Promise<AnisetteHeaders> {
    const errors: string[] = [];
    const servers = this.candidates();
    // An identity belongs to the server that provisioned it. Switching servers provisions it again,
    // which Apple sees as a new device and answers with "session expired", so that server goes first.
    const home = this.loadIdentity(userId).identity.provisionedWith;
    const at = home ? servers.findIndex((s) => s.url === home) : -1;
    if (at > 0) servers.unshift(...servers.splice(at, 1));
    for (const [i, s] of servers.entries()) {
      try {
        const h = await this.headersFrom(s.url, userId);
        this.db.run("UPDATE anisette_servers SET health = 'ok', last_success_at = ?, last_error = NULL WHERE id = ?", now(), s.id);
        if (i > 0) this.event('failover', s.url, `Used ${s.name} after ${i} server(s) failed: ${errors.join('; ')}`);
        return h;
      } catch (e) {
        const msg = (e as Error).message;
        errors.push(`${s.name}: ${msg}`);
        this.db.run("UPDATE anisette_servers SET health = ?, last_check_at = ?, last_error = ? WHERE id = ?", e instanceof NetError && e.kind === 'timeout' ? 'timeout' : 'error', now(), msg.slice(0, 300), s.id);
        this.event('error', s.url, msg);
      }
    }
    throw new AnisetteError(`No Anisette server could provide data: ${errors.join('; ')}`, 'unavailable');
  }

  status() {
    const s = getSettings(this.db).anisette;
    const servers = this.listServers();
    let selected: ReturnType<typeof serverView> | null = null;
    try {
      const c = this.candidates();
      selected = c.length ? serverView(c[0]) : null;
    } catch {
      selected = null;
    }
    const last = this.db.get("SELECT * FROM anisette_events WHERE kind IN ('error','sync-failed','health') ORDER BY id DESC LIMIT 1");
    return {
      mode: s.mode,
      failover: s.failover,
      local: this.localStatus(),
      provider: s.mode === 'local' ? 'local' : 'remote-v3',
      selectedServer: selected,
      servers,
      healthy: servers.filter((x) => x.enabled && x.health === 'ok').length,
      listUrl: s.listUrl,
      lastSyncAt: this.lastSyncAt,
      lastSyncError: this.lastSyncError,
      lastError: last ? { ts: last.ts, message: last.message, serverUrl: last.server_url } : null,
      failovers: this.db.all("SELECT ts, server_url, message FROM anisette_events WHERE kind = 'failover' ORDER BY id DESC LIMIT 20"),
    };
  }
}

function serverView(r: Row) {
  return {
    id: r.id as number,
    name: r.name as string,
    url: r.url as string,
    source: r.source as string,
    enabled: !!r.enabled,
    health: r.health as string,
    latencyMs: r.latency_ms as number | null,
    lastCheckAt: r.last_check_at as number | null,
    lastSuccessAt: r.last_success_at as number | null,
    lastError: r.last_error as string | null,
    clientInfo: r.client_info as string | null,
    userAgent: r.user_agent as string | null,
  };
}
