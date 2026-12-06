import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AppContext } from '../context.js';
import { getSettings } from '../context.js';
import { now, type Row } from '../db.js';
import { buildChain, parseP12, P12Error, type SigningIdentity } from '../signing/identity.js';
import { parseProfile, profileSummary, type ProvisioningProfile } from '../signing/profile.js';
import { checkOcsp, type OcspResult } from '../signing/ocsp.js';
import { secureDelete } from '../security/vault.js';
import { badRequest, conflict, forbidden, notFound } from '../http/errors.js';
import { hasPerm, type SessionUser } from '../auth.js';
import type { SignerKey } from '../signing/signer.js';

const CERT_PURPOSE = 'certificate-p12';

export interface CertificateMaterial {
  key: SignerKey;
  sha1: string;
  chainComplete: boolean;
}

function certView(r: Row) {
  return {
    id: r.id,
    scope: r.scope,
    ownerId: r.owner_id,
    name: r.name,
    commonName: r.common_name,
    teamId: r.team_id,
    teamName: r.team_name,
    serial: r.serial,
    issuer: r.issuer_cn,
    type: r.cert_type,
    notBefore: r.not_before,
    notAfter: r.not_after,
    sha1: r.sha1,
    hasPrivateKey: !!r.has_private_key,
    chainLength: r.chain_length,
    revocation: { status: r.revocation_status, checkedAt: r.revocation_checked_at, detail: r.revocation_detail },
    expired: r.not_after ? r.not_after < Date.now() : false,
    createdAt: r.created_at,
  };
}

function profileView(r: Row) {
  return {
    id: r.id,
    scope: r.scope,
    ownerId: r.owner_id,
    name: r.name,
    uuid: r.uuid,
    teamId: r.team_id,
    teamName: r.team_name,
    appIdName: r.app_id_name,
    applicationIdentifier: r.application_identifier,
    bundlePattern: r.bundle_pattern,
    type: r.profile_type,
    created: r.created,
    expires: r.expires,
    expired: r.expires ? r.expires < Date.now() : false,
    devices: JSON.parse(r.devices) as string[],
    provisionsAllDevices: !!r.provisions_all_devices,
    entitlements: JSON.parse(r.entitlements),
    certificateSha1s: JSON.parse(r.cert_sha1s) as string[],
    createdAt: r.created_at,
  };
}

export type CertificateView = ReturnType<typeof certView>;
export type ProfileView = ReturnType<typeof profileView>;

export class CredentialService {
  constructor(private ctx: AppContext) {}

  private get db() {
    return this.ctx.db;
  }

  // ------------------------------------------------------------ access

  /** Rows of a resource type the user may sign with: own personal ones and actively assigned shared ones. */
  usableIds(user: SessionUser, type: 'certificate' | 'profile'): Set<number> {
    const table = type === 'certificate' ? 'certificates' : 'profiles';
    const ids = new Set<number>();
    if (hasPerm(user, 'credentials.personal') || hasPerm(user, 'sign.personal') || hasPerm(user, 'appleid.use')) {
      for (const r of this.db.all(`SELECT id FROM ${table} WHERE scope = 'personal' AND owner_id = ?`, user.id)) ids.add(r.id);
    }
    if (hasPerm(user, 'sign.assigned')) {
      for (const r of this.db.all('SELECT resource_id FROM assignments WHERE resource_type = ? AND user_id = ? AND revoked_at IS NULL', type, user.id)) ids.add(r.resource_id);
    }
    return ids;
  }

  canUse(user: SessionUser, type: 'certificate' | 'profile', id: number): boolean {
    return this.usableIds(user, type).has(id);
  }

  canManage(user: SessionUser, row: Row): boolean {
    if (row.scope === 'shared') return hasPerm(user, 'admin.credentials');
    return row.owner_id === user.id && hasPerm(user, 'credentials.personal');
  }

  listCertificates(user: SessionUser, opts: { all?: boolean } = {}) {
    if (opts.all) {
      // Credential administrators see shared certificates and metadata of personal ones (never key
      // material); assignment administrators only need the shared ones they can assign.
      if (hasPerm(user, 'admin.credentials')) return this.db.all('SELECT * FROM certificates ORDER BY created_at DESC').map(certView);
      if (hasPerm(user, 'admin.assignments')) return this.db.all("SELECT * FROM certificates WHERE scope = 'shared' ORDER BY created_at DESC").map(certView);
      throw forbidden();
    }
    const ids = this.usableIds(user, 'certificate');
    for (const r of this.db.all("SELECT id FROM certificates WHERE scope = 'personal' AND owner_id = ?", user.id)) ids.add(r.id);
    if (!ids.size) return [];
    return this.db.all(`SELECT * FROM certificates WHERE id IN (${[...ids].join(',')}) ORDER BY created_at DESC`).map((r) => ({ ...certView(r), assigned: r.scope === 'shared' }));
  }

  listProfiles(user: SessionUser, opts: { all?: boolean } = {}) {
    if (opts.all) {
      if (hasPerm(user, 'admin.credentials')) return this.db.all('SELECT * FROM profiles ORDER BY created_at DESC').map(profileView);
      if (hasPerm(user, 'admin.assignments')) return this.db.all("SELECT * FROM profiles WHERE scope = 'shared' ORDER BY created_at DESC").map(profileView);
      throw forbidden();
    }
    const ids = this.usableIds(user, 'profile');
    for (const r of this.db.all("SELECT id FROM profiles WHERE scope = 'personal' AND owner_id = ?", user.id)) ids.add(r.id);
    if (!ids.size) return [];
    return this.db.all(`SELECT * FROM profiles WHERE id IN (${[...ids].join(',')}) ORDER BY created_at DESC`).map((r) => ({ ...profileView(r), assigned: r.scope === 'shared' }));
  }

  getCertificateRow(id: number): Row {
    const r = this.db.get('SELECT * FROM certificates WHERE id = ?', id);
    if (!r) throw notFound('Certificate');
    return r;
  }

  getProfileRow(id: number): Row {
    const r = this.db.get('SELECT * FROM profiles WHERE id = ?', id);
    if (!r) throw notFound('Profile');
    return r;
  }

  certificateView(id: number) {
    return certView(this.getCertificateRow(id));
  }

  profileView(id: number) {
    return profileView(this.getProfileRow(id));
  }

  // ------------------------------------------------------------ certificates

  /** viaAppleId: created by the Apple ID workflow, which needs appleid.use instead of credentials.personal. */
  async importCertificate(user: SessionUser, input: { scope: 'personal' | 'shared'; name: string; p12: Buffer; password: string; viaAppleId?: boolean }) {
    if (input.scope === 'shared' && !hasPerm(user, 'admin.credentials')) throw forbidden('Only administrators can upload shared certificates');
    const personalPerm = input.viaAppleId ? 'appleid.use' : 'credentials.personal';
    if (input.scope === 'personal' && !hasPerm(user, personalPerm)) throw forbidden('Your role cannot add personal certificates');
    if (input.p12.length > 1 << 20) throw badRequest('A .p12 file larger than 1 MB is not a signing certificate');
    let identity: SigningIdentity;
    try {
      identity = parseP12(input.p12, input.password);
    } catch (e) {
      throw badRequest(e instanceof P12Error ? e.message : `Unable to read the .p12 file: ${(e as Error).message}`);
    }
    if (!identity.privateKey) throw badRequest('The .p12 contains a certificate but no private key; signing needs both');
    const info = identity.info;
    const owner = input.scope === 'personal' ? user.id : null;
    const dup = this.db.get('SELECT id, name FROM certificates WHERE sha1 = ? AND scope = ? AND (owner_id IS ? OR owner_id = ?)', info.sha1, input.scope, owner, owner ?? -1);
    if (dup) throw conflict(`This certificate is already stored as "${dup.name}"`, { existingId: dup.id });
    const chain = buildChain(identity);

    const blobName = `${crypto.randomUUID()}.vsv`;
    const blobPath = path.join(this.ctx.cfg.paths.certificates, blobName);
    this.ctx.vault.writeFile(blobPath, Buffer.from(JSON.stringify({ p12: input.p12.toString('base64'), password: input.password })), CERT_PURPOSE);
    const issuerDer = chain.chain[0] ?? null;
    const id = this.db.run(
      `INSERT INTO certificates (owner_id, scope, name, common_name, team_id, team_name, serial, issuer_cn, cert_type, not_before, not_after, sha1, has_private_key,
        chain_length, ocsp_url, blob_path, created_by, created_at, issuer_der) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
      owner, input.scope, input.name || info.commonName, info.commonName, info.teamId, info.teamName, info.serial, info.issuerCN, info.certType,
      info.notBefore.getTime(), info.notAfter.getTime(), info.sha1, chain.chain.length, info.ocspUrl, blobName, user.id, now(), issuerDer ? issuerDer.toString('base64') : null,
    ).lastInsertRowid;
    const warnings: string[] = [];
    if (!chain.complete) warnings.push(`The certificate chain could not be completed (${chain.note}); signatures will contain only the certificates that were found`);
    if (info.notAfter.getTime() < Date.now()) warnings.push('The certificate has expired');
    if (info.certType === 'Unknown') warnings.push('The certificate name does not look like an Apple development or distribution certificate');
    const rev = await this.checkRevocation(id);
    if (rev.status === 'unknown') warnings.push(`Revocation status unknown: ${rev.detail}`);
    if (rev.status === 'revoked') warnings.push(`This certificate is revoked (${rev.detail}); it cannot be used for signing`);
    return { certificate: this.certificateView(id), warnings };
  }

  async checkRevocation(id: number): Promise<OcspResult> {
    const r = this.getCertificateRow(id);
    const issuer = r.issuer_der ? Buffer.from(r.issuer_der, 'base64') : null;
    let result: OcspResult;
    if (!issuer) result = { status: 'unknown', detail: 'The issuing certificate is not known, so OCSP cannot be asked', checkedAt: Date.now(), revokedAt: null, thisUpdate: null, nextUpdate: null };
    else if (!r.ocsp_url) result = { status: 'unknown', detail: 'The certificate has no OCSP address', checkedAt: Date.now(), revokedAt: null, thisUpdate: null, nextUpdate: null };
    else {
      const certDer = this.loadIdentity(id).certDer;
      result = await checkOcsp(certDer, issuer, r.ocsp_url);
    }
    const previous = r.revocation_status;
    this.db.run('UPDATE certificates SET revocation_status = ?, revocation_checked_at = ?, revocation_detail = ? WHERE id = ?', result.status, result.checkedAt, result.detail, id);
    if (result.status === 'revoked' && previous !== 'revoked') this.notifyAffected(id, 'certificate-revoked', `Certificate revoked: ${r.name}`, `${r.common_name} was revoked. Signing with it is blocked.`);
    return result;
  }

  /** Owner and every user with an active assignment. */
  affectedUsers(type: 'certificate' | 'profile', id: number): number[] {
    const table = type === 'certificate' ? 'certificates' : 'profiles';
    const r = this.db.get(`SELECT owner_id FROM ${table} WHERE id = ?`, id);
    const users = new Set<number>();
    if (r?.owner_id) users.add(r.owner_id);
    for (const a of this.db.all('SELECT user_id FROM assignments WHERE resource_type = ? AND resource_id = ? AND revoked_at IS NULL', type, id)) users.add(a.user_id);
    return [...users];
  }

  private notifyAffected(id: number, kind: string, title: string, body: string) {
    for (const u of this.affectedUsers('certificate', id)) void this.ctx.notify.send(u, { kind, title, body, link: '/certificates' });
  }

  private loadIdentity(id: number): SigningIdentity {
    const r = this.getCertificateRow(id);
    const blob = JSON.parse(this.ctx.vault.readFile(path.join(this.ctx.cfg.paths.certificates, r.blob_path), CERT_PURPOSE).toString('utf8')) as { p12: string; password: string };
    return parseP12(Buffer.from(blob.p12, 'base64'), blob.password);
  }

  /** Decrypts signing material for a job. Never exposed through the API. */
  loadSigningMaterial(id: number): CertificateMaterial {
    const identity = this.loadIdentity(id);
    if (!identity.privateKey) throw new Error('The certificate has no private key');
    const chain = buildChain(identity);
    return {
      key: { certDer: identity.certDer, privateKey: identity.privateKey, chainDer: chain.chain, subjectCN: identity.info.commonName, teamId: identity.info.teamId ?? '' },
      sha1: identity.info.sha1,
      chainComplete: chain.complete,
    };
  }

  deleteCertificate(user: SessionUser, id: number) {
    const r = this.getCertificateRow(id);
    if (!this.canManage(user, r)) throw forbidden();
    const active = this.db.scalar("SELECT COUNT(*) AS n FROM jobs WHERE certificate_id = ? AND status NOT IN ('completed','failed','cancelled')", id);
    if (active) throw conflict('The certificate is used by a running or queued job');
    secureDelete(path.join(this.ctx.cfg.paths.certificates, r.blob_path));
    this.db.tx(() => {
      this.db.run("UPDATE assignments SET revoked_at = ?, revoked_by = ? WHERE resource_type = 'certificate' AND resource_id = ? AND revoked_at IS NULL", now(), user.id, id);
      this.db.run('DELETE FROM certificates WHERE id = ?', id);
    });
    return r;
  }

  renameCertificate(user: SessionUser, id: number, name: string) {
    const r = this.getCertificateRow(id);
    if (!this.canManage(user, r)) throw forbidden();
    this.db.run('UPDATE certificates SET name = ? WHERE id = ?', name, id);
  }

  // ------------------------------------------------------------ profiles

  importProfile(user: SessionUser, input: { scope: 'personal' | 'shared'; name?: string; data: Buffer; viaAppleId?: boolean }) {
    if (input.scope === 'shared' && !hasPerm(user, 'admin.credentials')) throw forbidden('Only administrators can upload shared profiles');
    const personalPerm = input.viaAppleId ? 'appleid.use' : 'credentials.personal';
    if (input.scope === 'personal' && !hasPerm(user, personalPerm)) throw forbidden('Your role cannot add personal profiles');
    if (input.data.length > 2 << 20) throw badRequest('The file is too large to be a provisioning profile');
    let p: ProvisioningProfile;
    try {
      p = parseProfile(input.data);
    } catch (e) {
      throw badRequest(`Not a valid provisioning profile: ${(e as Error).message}`);
    }
    const owner = input.scope === 'personal' ? user.id : null;
    const sha256 = crypto.createHash('sha256').update(input.data).digest('hex');
    const dup = this.db.get('SELECT id, name FROM profiles WHERE sha256 = ? AND scope = ? AND (owner_id IS ? OR owner_id = ?)', sha256, input.scope, owner, owner ?? -1);
    if (dup) throw conflict(`This profile is already stored as "${dup.name}"`, { existingId: dup.id });
    const file = `${crypto.randomUUID()}.mobileprovision`;
    fs.writeFileSync(path.join(this.ctx.cfg.paths.profiles, file), input.data, { mode: 0o600 });
    const s = profileSummary(p);
    const id = this.db.run(
      `INSERT INTO profiles (owner_id, scope, name, uuid, team_id, team_name, app_id_name, application_identifier, bundle_pattern, profile_type, created, expires, devices,
        provisions_all_devices, entitlements, cert_sha1s, file_path, sha256, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      owner, input.scope, input.name || p.name, p.uuid, p.teamId, p.teamName, p.appIdName, p.applicationIdentifier, p.bundlePattern, p.type,
      p.created?.getTime() ?? null, p.expires?.getTime() ?? null, JSON.stringify(p.devices), p.provisionsAllDevices ? 1 : 0, JSON.stringify(s.entitlements),
      JSON.stringify(p.certificateSha1s), file, sha256, user.id, now(),
    ).lastInsertRowid;
    const warnings: string[] = [];
    if (p.expires && p.expires.getTime() < Date.now()) warnings.push('The profile has expired');
    return { profile: this.profileView(id), warnings };
  }

  loadProfile(id: number): ProvisioningProfile {
    const r = this.getProfileRow(id);
    return parseProfile(fs.readFileSync(path.join(this.ctx.cfg.paths.profiles, r.file_path)));
  }

  profileFile(id: number): string {
    return path.join(this.ctx.cfg.paths.profiles, this.getProfileRow(id).file_path);
  }

  deleteProfile(user: SessionUser, id: number) {
    const r = this.getProfileRow(id);
    if (!this.canManage(user, r)) throw forbidden();
    const active = this.db.scalar("SELECT COUNT(*) AS n FROM jobs WHERE profile_id = ? AND status NOT IN ('completed','failed','cancelled')", id);
    if (active) throw conflict('The profile is used by a running or queued job');
    fs.rmSync(path.join(this.ctx.cfg.paths.profiles, r.file_path), { force: true });
    this.db.tx(() => {
      this.db.run("UPDATE assignments SET revoked_at = ?, revoked_by = ? WHERE resource_type = 'profile' AND resource_id = ? AND revoked_at IS NULL", now(), user.id, id);
      this.db.run('DELETE FROM profiles WHERE id = ?', id);
    });
    return r;
  }

  renameProfile(user: SessionUser, id: number, name: string) {
    const r = this.getProfileRow(id);
    if (!this.canManage(user, r)) throw forbidden();
    this.db.run('UPDATE profiles SET name = ? WHERE id = ?', name, id);
  }

  // ------------------------------------------------------------ pairing checks

  /** Validates a certificate/profile pair before a job is queued (section 6.2). Returns problems and warnings. */
  checkPair(certId: number, profileIds: number[], bundleId: string | null) {
    const problems: string[] = [];
    const warnings: string[] = [];
    const c = this.getCertificateRow(certId);
    if (c.not_after && c.not_after < Date.now()) problems.push(`Certificate "${c.name}" expired on ${new Date(c.not_after).toISOString().slice(0, 10)}`);
    if (c.revocation_status === 'revoked') problems.push(`Certificate "${c.name}" is revoked`);
    if (c.revocation_status === 'unknown' || c.revocation_status === 'unchecked') {
      const msg = `Revocation status of "${c.name}" is unknown (${c.revocation_detail ?? 'not checked yet'})`;
      if (getSettings(this.db).blockUnknownRevocation) problems.push(msg);
      else warnings.push(msg);
    }
    for (const pid of profileIds) {
      const p = this.getProfileRow(pid);
      if (p.expires && p.expires < Date.now()) problems.push(`Profile "${p.name}" expired on ${new Date(p.expires).toISOString().slice(0, 10)}`);
      if (!JSON.parse(p.cert_sha1s).includes(c.sha1)) problems.push(`Profile "${p.name}" does not include certificate "${c.name}" (${c.sha1.slice(0, 8)}…)`);
      if (p.team_id !== c.team_id) problems.push(`Profile "${p.name}" belongs to team ${p.team_id}, the certificate to team ${c.team_id}`);
      if (p.expires && p.expires - Date.now() < getSettings(this.db).expiryWarningDays * 86400000) warnings.push(`Profile "${p.name}" expires on ${new Date(p.expires).toISOString().slice(0, 10)}`);
    }
    if (bundleId && profileIds.length) {
      const main = this.getProfileRow(profileIds[0]);
      const pattern: string = main.bundle_pattern;
      const ok = pattern === '*' || (pattern.endsWith('*') ? bundleId.startsWith(pattern.slice(0, -1)) : pattern === bundleId);
      if (!ok) problems.push(`Bundle ID ${bundleId} is not covered by profile "${main.name}" (App ID ${main.application_identifier}); change the bundle ID or choose another profile`);
    }
    if (c.not_after && c.not_after - Date.now() < getSettings(this.db).expiryWarningDays * 86400000 && c.not_after > Date.now()) warnings.push(`Certificate "${c.name}" expires on ${new Date(c.not_after).toISOString().slice(0, 10)}`);
    return { problems, warnings };
  }

  // ------------------------------------------------------------ assignments

  assign(admin: SessionUser, type: 'certificate' | 'profile', resourceId: number, userIds: number[]) {
    const row = type === 'certificate' ? this.getCertificateRow(resourceId) : this.getProfileRow(resourceId);
    if (row.scope !== 'shared') throw badRequest('Only shared credentials can be assigned');
    const added: number[] = [];
    this.db.tx(() => {
      for (const uid of userIds) {
        if (!this.db.get('SELECT id FROM users WHERE id = ?', uid)) throw notFound(`User ${uid}`);
        const exists = this.db.get('SELECT id FROM assignments WHERE resource_type = ? AND resource_id = ? AND user_id = ? AND revoked_at IS NULL', type, resourceId, uid);
        if (exists) continue;
        this.db.run('INSERT INTO assignments (resource_type, resource_id, user_id, assigned_by, created_at) VALUES (?, ?, ?, ?, ?)', type, resourceId, uid, admin.id, now());
        added.push(uid);
      }
    });
    for (const uid of added) void this.ctx.notify.send(uid, { kind: 'assignment', title: `New ${type} available`, body: `"${row.name}" was assigned to you.`, link: type === 'certificate' ? '/certificates' : '/profiles' });
    return added;
  }

  revokeAssignment(admin: SessionUser, assignmentId: number) {
    const a = this.db.get('SELECT * FROM assignments WHERE id = ?', assignmentId);
    if (!a) throw notFound('Assignment');
    if (a.revoked_at) return a;
    this.db.run('UPDATE assignments SET revoked_at = ?, revoked_by = ? WHERE id = ?', now(), admin.id, assignmentId);
    return a;
  }

  listAssignments(filter: { userId?: number; includeRevoked?: boolean } = {}) {
    const where: string[] = [];
    const params: (number | string)[] = [];
    if (filter.userId) { where.push('a.user_id = ?'); params.push(filter.userId); }
    if (!filter.includeRevoked) where.push('a.revoked_at IS NULL');
    return this.db.all(
      `SELECT a.*, u.username, ab.username AS assigned_by_name, rb.username AS revoked_by_name,
        CASE a.resource_type WHEN 'certificate' THEN (SELECT name FROM certificates WHERE id = a.resource_id) ELSE (SELECT name FROM profiles WHERE id = a.resource_id) END AS resource_name
       FROM assignments a JOIN users u ON u.id = a.user_id LEFT JOIN users ab ON ab.id = a.assigned_by LEFT JOIN users rb ON rb.id = a.revoked_by
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY a.created_at DESC LIMIT 1000`,
      ...params,
    ).map((a) => ({
      id: a.id, resourceType: a.resource_type, resourceId: a.resource_id, resourceName: a.resource_name, userId: a.user_id, username: a.username,
      assignedBy: a.assigned_by_name, createdAt: a.created_at, revokedAt: a.revoked_at, revokedBy: a.revoked_by_name,
    }));
  }

  // ------------------------------------------------------------ background checks

  async periodicChecks() {
    const s = getSettings(this.db);
    const stale = Date.now() - s.revocationCheckHours * 3600000;
    for (const c of this.db.all("SELECT id FROM certificates WHERE revocation_status != 'revoked' AND (revocation_checked_at IS NULL OR revocation_checked_at < ?)", stale)) {
      try {
        await this.checkRevocation(c.id);
      } catch {
        /* status stays as it was; next round retries */
      }
    }
    // Expiry warnings, once per resource per user per day.
    const soon = Date.now() + s.expiryWarningDays * 86400000;
    const today = new Date().toISOString().slice(0, 10);
    const sent = new Set(this.db.getSetting<string[]>(`expiry-notices-${today}`, []));
    const notices: string[] = [];
    for (const c of this.db.all('SELECT id, name, not_after FROM certificates WHERE not_after BETWEEN ? AND ?', Date.now(), soon)) {
      for (const u of this.affectedUsers('certificate', c.id)) {
        const k = `c${c.id}u${u}`;
        if (sent.has(k)) continue;
        notices.push(k);
        void this.ctx.notify.send(u, { kind: 'expiry', title: `Certificate expires soon: ${c.name}`, body: `Expires on ${new Date(c.not_after).toISOString().slice(0, 10)}.`, link: '/certificates' });
      }
    }
    for (const p of this.db.all('SELECT id, name, expires FROM profiles WHERE expires BETWEEN ? AND ?', Date.now(), soon)) {
      for (const u of this.affectedUsers('profile', p.id)) {
        const k = `p${p.id}u${u}`;
        if (sent.has(k)) continue;
        notices.push(k);
        void this.ctx.notify.send(u, { kind: 'expiry', title: `Profile expires soon: ${p.name}`, body: `Expires on ${new Date(p.expires).toISOString().slice(0, 10)}.`, link: '/profiles' });
      }
    }
    if (notices.length) this.db.setSetting(`expiry-notices-${today}`, [...sent, ...notices]);
  }
}
