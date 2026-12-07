import crypto from 'node:crypto';
import os from 'node:os';
import forge from 'node-forge';
import type { AppContext } from '../context.js';
import { now, type Row } from '../db.js';
import { audit } from '../audit.js';
import { badRequest, conflict, forbidden, HttpError, notFound } from '../http/errors.js';
import { hasPerm, type SessionUser } from '../auth.js';
import { parseProfile } from '../signing/profile.js';
import type { AnisetteHeaders } from './anisette.js';
import * as gsa from './gsa.js';
import * as dev from './devservices.js';

/**
 * Apple ID workflow (spec section 10): sign-in with two-factor, the Xcode developer token, and
 * provisioning (certificate, App ID, device, team profile) imported as the user's personal credentials.
 *
 * Built from AltSign and icloud-auth. Apple can change this private protocol at any time; nothing here
 * has been exercised against Apple from this codebase yet.
 */

const SECRET_PURPOSE = 'apple-account';
const PENDING_TTL = 10 * 60_000;
const UDID_RE = /^([0-9A-Fa-f]{40}|[0-9A-Fa-f]{8}-[0-9A-Fa-f]{16})$/;

interface AccountSecret {
  dsid: string;
  authToken: string;
  tokenExpiry: number | null;
  password: string | null; // only when the user chose to keep it for renewal
}

interface PendingLogin {
  id: string;
  userId: number;
  appleId: string;
  password: string;
  remember: boolean;
  adsid: string;
  idmsToken: string;
  method: 'trusted-device' | 'sms';
  phones: gsa.TrustedPhone[];
  phoneId: number | null;
  expiresAt: number;
}

/** Limits reported for free accounts; spec 10.2 requires them to be confirmed before they are stated as fact. */
export const FREE_ACCOUNT_LIMITS = {
  certificateDays: 7,
  newAppIdsPer7Days: 10,
  activeApps: 3,
  confirmed: false,
  note: 'Reported by the community for free Apple IDs; not yet confirmed against Apple for this project.',
};

function wrapError(e: unknown): HttpError {
  if (e instanceof HttpError) return e;
  if (e instanceof gsa.GsaError) {
    const status = e.kind === 'credentials' || e.kind === 'two-factor-code' ? 400 : 502;
    return new HttpError(status, e.message, `apple_${e.kind.replace(/-/g, '_')}`, { code: e.code ?? null });
  }
  if (e instanceof dev.DevServicesError) {
    if (e.kind === 'session') return new HttpError(401, e.message, 'apple_session_expired');
    return new HttpError(e.kind === 'limit' ? 409 : 502, e.message, e.kind === 'limit' ? 'apple_limit' : 'apple_error', { resultCode: e.resultCode });
  }
  return new HttpError(502, (e as Error).message, 'apple_error');
}

export class AppleAccountService {
  private pending = new Map<string, PendingLogin>();

  constructor(private ctx: AppContext) {}

  private get db() {
    return this.ctx.db;
  }

  private ensure(user: SessionUser) {
    if (!hasPerm(user, 'appleid.use')) throw forbidden('Your role cannot use Apple ID provisioning');
  }

  private row(user: SessionUser, id: number): Row {
    const r = this.db.get('SELECT * FROM apple_accounts WHERE id = ?', id);
    if (!r || r.user_id !== user.id) throw notFound('Apple account');
    return r;
  }

  private view(r: Row) {
    const secret = r.secret ? this.ctx.vault.decryptJson<AccountSecret>(r.secret, SECRET_PURPOSE) : null;
    const expired = !secret || (secret.tokenExpiry !== null && secret.tokenExpiry < Date.now());
    return {
      id: r.id as number,
      appleId: r.apple_id as string,
      status: (r.status === 'active' && expired ? 'expired' : r.status) as string,
      teamId: r.team_id as string | null,
      teamName: r.team_name as string | null,
      teamType: r.team_type as string | null,
      tokenExpiresAt: secret?.tokenExpiry ?? null,
      passwordStored: !!secret?.password,
      lastError: r.last_error as string | null,
      createdAt: r.created_at as number,
      updatedAt: r.updated_at as number,
      limits: r.team_type === 'free' ? FREE_ACCOUNT_LIMITS : null,
    };
  }

  list(user: SessionUser) {
    this.ensure(user);
    return this.db.all('SELECT * FROM apple_accounts WHERE user_id = ? ORDER BY apple_id', user.id).map((r) => this.view(r));
  }

  private async anisette(user: SessionUser): Promise<AnisetteHeaders> {
    try {
      return await this.ctx.anisette.getHeaders(user.id);
    } catch (e) {
      throw new HttpError(503, `Anisette data unavailable: ${(e as Error).message}`, 'anisette_unavailable');
    }
  }

  private purgePending() {
    const t = Date.now();
    for (const [k, p] of this.pending) if (p.expiresAt < t) this.pending.delete(k);
  }

  /** Step 1. Either completes, or returns a pending login that needs a verification code. */
  async startLogin(user: SessionUser, appleIdRaw: string, password: string, remember: boolean, ip: string | null) {
    this.ensure(user);
    this.purgePending();
    const appleId = appleIdRaw.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+$/.test(appleId) && !/^\+?\d{6,15}$/.test(appleId)) throw badRequest('Enter the Apple ID email address or phone number');
    if (!password) throw badRequest('Enter the Apple ID password');
    const a = await this.anisette(user);
    let outcome: gsa.LoginOutcome;
    try {
      outcome = await gsa.srpLogin(appleId, password, a);
    } catch (e) {
      audit(this.db, { id: user.id, username: user.username, ip }, 'apple.login_failed', { type: 'apple_id', id: appleId }, { error: (e as Error).message });
      throw wrapError(e);
    }
    if (outcome.state === 'authenticated') return { state: 'authenticated' as const, account: await this.finish(user, appleId, password, remember, a, outcome, ip) };

    const p: PendingLogin = {
      id: crypto.randomBytes(16).toString('hex'), userId: user.id, appleId, password, remember,
      adsid: outcome.adsid, idmsToken: outcome.idmsToken, method: outcome.state === 'needs-sms' ? 'sms' : 'trusted-device',
      phones: [], phoneId: null, expiresAt: Date.now() + PENDING_TTL,
    };
    try {
      if (p.method === 'trusted-device') await gsa.requestTrustedDeviceCode(a, p.adsid, p.idmsToken);
      else {
        p.phones = await gsa.listTrustedPhones(a, p.adsid, p.idmsToken);
        if (!p.phones.length) throw new gsa.GsaError('Apple asked for SMS verification but listed no trusted phone number', 'server');
        p.phoneId = p.phones[0].id;
        await gsa.sendSmsCode(a, p.adsid, p.idmsToken, p.phoneId);
      }
    } catch (e) {
      throw wrapError(e);
    }
    this.pending.set(p.id, p);
    return {
      state: 'needs-code' as const,
      loginId: p.id,
      method: p.method,
      phones: p.phones.map((x) => ({ id: x.id, number: x.numberWithDialCode, lastTwoDigits: x.lastTwoDigits })),
      phoneId: p.phoneId,
      expiresAt: p.expiresAt,
    };
  }

  private pendingFor(user: SessionUser, loginId: string): PendingLogin {
    this.purgePending();
    const p = this.pending.get(loginId);
    if (!p || p.userId !== user.id) throw badRequest('This sign-in has expired. Start again.');
    return p;
  }

  async resendCode(user: SessionUser, loginId: string, phoneId?: number) {
    const p = this.pendingFor(user, loginId);
    const a = await this.anisette(user);
    try {
      if (p.method === 'trusted-device' && phoneId === undefined) await gsa.requestTrustedDeviceCode(a, p.adsid, p.idmsToken);
      else {
        if (!p.phones.length) p.phones = await gsa.listTrustedPhones(a, p.adsid, p.idmsToken);
        const id = phoneId ?? p.phoneId ?? p.phones[0]?.id;
        if (id === undefined || !p.phones.some((x) => x.id === id)) throw badRequest('Unknown phone number');
        p.method = 'sms';
        p.phoneId = id;
        await gsa.sendSmsCode(a, p.adsid, p.idmsToken, id);
      }
    } catch (e) {
      throw wrapError(e);
    }
    p.expiresAt = Date.now() + PENDING_TTL;
    return { ok: true, method: p.method, phoneId: p.phoneId };
  }

  /** Step 2. Verifies the code, then signs in again as AltSign does; the second login completes without a challenge. */
  async submitCode(user: SessionUser, loginId: string, codeRaw: string, ip: string | null) {
    const p = this.pendingFor(user, loginId);
    const code = codeRaw.replace(/\s/g, '');
    if (!/^\d{6}$/.test(code)) throw badRequest('The verification code has six digits');
    const t0 = Date.now();
    const step = (what: string) => console.log(`[vesper] apple sign-in, code step: ${what} (${Date.now() - t0} ms)`);
    const a = await this.anisette(user);
    step('anisette headers ready');
    try {
      if (p.method === 'trusted-device') await gsa.validateTrustedDeviceCode(a, p.adsid, p.idmsToken, code);
      else await gsa.verifySmsCode(a, p.adsid, p.idmsToken, p.phoneId!, code);
    } catch (e) {
      step(`code check failed: ${(e as Error).message}`);
      throw wrapError(e);
    }
    step('Apple accepted the code');
    this.pending.delete(loginId);
    const a2 = await this.anisette(user);
    let outcome: gsa.LoginOutcome;
    try {
      outcome = await gsa.srpLogin(p.appleId, p.password, a2);
    } catch (e) {
      step(`second sign-in failed: ${(e as Error).message}`);
      throw wrapError(e);
    }
    step(`second sign-in answered: ${outcome.state}`);
    if (outcome.state !== 'authenticated') throw new HttpError(502, 'Apple still asks for verification after the code was accepted. Wait a minute and sign in again.', 'apple_two_factor_loop');
    try {
      const account = await this.finish(user, p.appleId, p.password, p.remember, a2, outcome, ip);
      step('account saved');
      return { state: 'authenticated' as const, account };
    } catch (e) {
      step(`developer services failed: ${(e as Error).message}`);
      throw e;
    }
  }

  private async finish(user: SessionUser, appleId: string, password: string, remember: boolean, a: AnisetteHeaders, o: Extract<gsa.LoginOutcome, { state: 'authenticated' }>, ip: string | null) {
    let token: { token: string; expiry: number | null };
    let teams: dev.Team[];
    try {
      token = await gsa.fetchXcodeToken(a, o.adsid, o.idmsToken, o.sk, o.c);
      const session: dev.DevSession = { dsid: o.adsid, authToken: token.token, anisette: a };
      await dev.viewDeveloper(session);
      teams = await dev.listTeams(session);
    } catch (e) {
      throw wrapError(e);
    }
    const secret: AccountSecret = { dsid: o.adsid, authToken: token.token, tokenExpiry: token.expiry, password: remember ? password : null };
    const existing = this.db.get('SELECT * FROM apple_accounts WHERE user_id = ? AND apple_id = ?', user.id, appleId);
    // A new free Apple ID often has no team until its owner has accepted Apple's developer agreement once.
    const team: Partial<dev.Team> = (existing && teams.find((t) => t.id === existing.team_id)) || teams[0] || {};
    const noTeamNote = team.id ? null : 'This Apple ID has no developer team yet. Sign in once at developer.apple.com/account with it and accept the agreement, then use Refresh in the Team section.';
    const enc = this.ctx.vault.encryptJson(secret, SECRET_PURPOSE);
    let id: number;
    if (existing) {
      this.db.run("UPDATE apple_accounts SET status = 'active', secret = ?, team_id = ?, team_name = ?, team_type = ?, last_error = ?, updated_at = ? WHERE id = ?", enc, team.id ?? null, team.name ?? null, team.type ?? null, noTeamNote, now(), existing.id);
      id = existing.id;
    } else {
      id = this.db.run(
        "INSERT INTO apple_accounts (user_id, apple_id, status, secret, team_id, team_name, team_type, created_at, updated_at) VALUES (?, ?, 'active', ?, ?, ?, ?, ?, ?)",
        user.id, appleId, enc, team.id ?? null, team.name ?? null, team.type ?? null, now(), now(),
      ).lastInsertRowid;
    }
    audit(this.db, { id: user.id, username: user.username, ip }, 'apple.login', { type: 'apple_account', id }, { appleId, team: team.id ?? null, teamType: team.type ?? null });
    return { ...this.view(this.db.get('SELECT * FROM apple_accounts WHERE id = ?', id)!), teams };
  }

  /** A developer-services session for an account, renewing with a stored password when the token expired. */
  private async session(user: SessionUser, r: Row, force = false): Promise<dev.DevSession> {
    if (!r.secret) throw new HttpError(401, 'This Apple ID is signed out. Sign in again.', 'apple_session_expired');
    const secret = this.ctx.vault.decryptJson<AccountSecret>(r.secret, SECRET_PURPOSE);
    const a = await this.anisette(user);
    if (!force && (secret.tokenExpiry === null || secret.tokenExpiry > Date.now() + 60_000)) return { dsid: secret.dsid, authToken: secret.authToken, anisette: a };
    if (!secret.password) {
      this.db.run("UPDATE apple_accounts SET status = 'expired', updated_at = ? WHERE id = ?", now(), r.id);
      throw new HttpError(401, 'The Apple session expired. Sign in again.', 'apple_session_expired');
    }
    let o: gsa.LoginOutcome;
    try {
      o = await gsa.srpLogin(r.apple_id, secret.password, a);
    } catch (e) {
      this.db.run("UPDATE apple_accounts SET status = 'error', last_error = ?, updated_at = ? WHERE id = ?", (e as Error).message, now(), r.id);
      throw wrapError(e);
    }
    if (o.state !== 'authenticated') {
      this.db.run("UPDATE apple_accounts SET status = 'expired', updated_at = ? WHERE id = ?", now(), r.id);
      throw new HttpError(401, 'Apple asks for two-factor verification again. Sign in again.', 'apple_session_expired');
    }
    try {
      const t = await gsa.fetchXcodeToken(a, o.adsid, o.idmsToken, o.sk, o.c);
      const next: AccountSecret = { ...secret, dsid: o.adsid, authToken: t.token, tokenExpiry: t.expiry };
      this.db.run("UPDATE apple_accounts SET status = 'active', secret = ?, last_error = NULL, updated_at = ? WHERE id = ?", this.ctx.vault.encryptJson(next, SECRET_PURPOSE), now(), r.id);
      return { dsid: next.dsid, authToken: next.authToken, anisette: a };
    } catch (e) {
      throw wrapError(e);
    }
  }

  private async call<T>(user: SessionUser, id: number, fn: (s: dev.DevSession, r: Row) => Promise<T>): Promise<T> {
    this.ensure(user);
    const r = this.row(user, id);
    const s = await this.session(user, r);
    try {
      return await fn(s, r);
    } catch (e) {
      let err = wrapError(e);
      if (err.code === 'apple_session_expired') {
        // Apple dropped the session: sign in again with the stored password (if it was kept) and retry once.
        try {
          console.log(`[vesper] apple account ${r.id}: session rejected by Apple, signing in again`);
          return await fn(await this.session(user, r, true), r);
        } catch (e2) {
          err = wrapError(e2);
        }
      }
      if (err.code === 'apple_session_expired') this.db.run("UPDATE apple_accounts SET status = 'expired', updated_at = ? WHERE id = ?", now(), r.id);
      else this.db.run('UPDATE apple_accounts SET last_error = ?, updated_at = ? WHERE id = ?', err.message, now(), r.id);
      throw err;
    }
  }

  teams(user: SessionUser, id: number) {
    return this.call(user, id, (s) => dev.listTeams(s));
  }

  async selectTeam(user: SessionUser, id: number, teamId: string) {
    const teams = await this.teams(user, id);
    const t = teams.find((x) => x.id === teamId);
    if (!t) throw badRequest('This Apple ID is not a member of that team');
    this.db.run('UPDATE apple_accounts SET team_id = ?, team_name = ?, team_type = ?, updated_at = ? WHERE id = ?', t.id, t.name, t.type, now(), id);
    return this.view(this.row(user, id));
  }

  devices(user: SessionUser, id: number) {
    return this.call(user, id, (s, r) => dev.listDevices(s, r.team_id));
  }

  removeDevice(user: SessionUser, id: number, deviceId: string) {
    return this.call(user, id, async (s, r) => {
      await dev.deleteDevice(s, r.team_id, deviceId);
      audit(this.db, { id: user.id, username: user.username }, 'apple.device_removed', { type: 'apple_account', id }, { deviceId });
      return { ok: true };
    });
  }

  registerDevice(user: SessionUser, id: number, name: string, udid: string) {
    if (!UDID_RE.test(udid)) throw badRequest('The UDID has an invalid format');
    return this.call(user, id, async (s, r) => {
      const d = await dev.addDevice(s, r.team_id, name || 'iPhone', udid);
      audit(this.db, { id: user.id, username: user.username }, 'apple.device_registered', { type: 'apple_account', id }, { udid: udid.slice(0, 8) });
      return d;
    });
  }

  appIds(user: SessionUser, id: number) {
    return this.call(user, id, (s, r) => dev.listAppIds(s, r.team_id));
  }

  certificates(user: SessionUser, id: number) {
    return this.call(user, id, async (s, r) => (await dev.listCertificates(s, r.team_id)).map((c) => ({ id: c.id, name: c.name, serialNumber: c.serialNumber, machineName: c.machineName })));
  }

  revokeCertificate(user: SessionUser, id: number, certId: string) {
    return this.call(user, id, async (s, r) => {
      await dev.revokeCertificate(s, r.team_id, certId);
      audit(this.db, { id: user.id, username: user.username }, 'apple.certificate_revoked', { type: 'apple_account', id }, { certId });
      return { ok: true };
    });
  }

  /**
   * Creates (or reuses) what signing one app needs: a development certificate whose private key this
   * server holds, an explicit App ID, the device registration and the team provisioning profile.
   */
  provision(user: SessionUser, id: number, input: { bundleId: string; appName: string; udid?: string; deviceName?: string; revokeExisting?: boolean; extensionIds?: string[]; appGroups?: string[]; distribution?: 'development' | 'adhoc' }) {
    const adhoc = input.distribution === 'adhoc';
    if (!/^[A-Za-z0-9.-]{1,155}$/.test(input.bundleId) || input.bundleId.includes('*')) throw badRequest('Enter an explicit bundle identifier (letters, digits, dots and hyphens)');
    if (input.udid && !UDID_RE.test(input.udid)) throw badRequest('The UDID has an invalid format');
    return this.call(user, id, async (s, r) => {
      const teamId: string = r.team_id;
      const log: string[] = [];
      if (adhoc && r.team_type === 'free') throw badRequest('Ad Hoc profiles need a paid Apple Developer Program membership. This Apple ID is a free account; use the development option.');
      if (input.udid) {
        const devices = await dev.listDevices(s, teamId);
        if (!devices.some((d) => d.udid.toLowerCase() === input.udid!.toLowerCase())) {
          await dev.addDevice(s, teamId, input.deviceName || 'iPhone', input.udid);
          log.push('Registered the device');
        }
      }

      if (!input.udid && (await dev.listDevices(s, teamId)).length === 0) {
        throw badRequest('This Apple ID has no iPhone registered yet. Enter the iPhone UDID (the Get UDID from an iPhone button finds it) so it can be registered first.');
      }

      const certificateId = await this.ensureCertificate(user, s, r, !!input.revokeExisting, log, adhoc ? 'IOS_DISTRIBUTION' : 'IOS_DEVELOPMENT');

      const appIds = await dev.listAppIds(s, teamId);
      let bundleId = input.bundleId;
      let appId = appIds.find((x) => x.bundleId === bundleId);
      if (!appId) {
        try {
          appId = await dev.addAppId(s, teamId, input.appName, bundleId);
          log.push(`Created App ID ${bundleId}`);
        } catch (e) {
          // 9401: another team owns this identifier. Make it this team's own by adding the team ID, which is unique to the team.
          if (!(e instanceof dev.DevServicesError) || e.resultCode !== 9401) throw e;
          const own = `${input.bundleId}.${teamId.toLowerCase()}`.slice(0, 155);
          log.push(`${input.bundleId} belongs to another team; using ${own} instead`);
          bundleId = own;
          appId = appIds.find((x) => x.bundleId === bundleId);
          if (!appId) {
            appId = await dev.addAppId(s, teamId, input.appName, bundleId);
            log.push(`Created App ID ${bundleId}`);
          }
        }
      }
      const importFor = (name: string, data: Buffer): number => {
        try {
          return this.ctx.credentials.importProfile(user, { scope: 'personal', name: `${name} (Apple ID)`, data, viaAppleId: true }).profile.id;
        } catch (e) {
          if (e instanceof HttpError && e.status === 409) return (e.details as { existingId: number }).existingId;
          throw e;
        }
      };
      // App Groups: the same IDs the app asks for, with the team ID added so they are the team's own. Assigned before
      // the profile is downloaded, because the profile only lists the groups assigned at that moment.
      let groupIds: string[] = [];
      const wanted = (input.appGroups ?? []).filter((g) => /^group\.[A-Za-z0-9.-]{1,120}$/.test(g)).slice(0, 10);
      if (wanted.length) {
        try {
          const existing = await dev.listAppGroups(s, teamId);
          for (const orig of wanted) {
            const identifier = `${orig}.${teamId.toLowerCase()}`;
            let g = existing.find((x) => x.identifier === identifier);
            if (!g) {
              g = await dev.addAppGroup(s, teamId, `${input.appName} ${orig.slice(6)}`.slice(0, 60), identifier);
              existing.push(g);
              log.push(`Created App Group ${identifier}`);
            }
            groupIds.push(g.id);
          }
        } catch (e) {
          if (!(e instanceof dev.DevServicesError)) throw e;
          groupIds = [];
          log.push(`App Groups were skipped: ${e.message}`);
        }
      }
      const assignGroups = async (appIdId: string, name: string) => {
        if (!groupIds.length) return;
        try {
          await dev.assignAppGroups(s, teamId, appIdId, groupIds);
          log.push(`Assigned ${groupIds.length} App Group${groupIds.length === 1 ? '' : 's'} to ${name}`);
        } catch (e) {
          if (!(e instanceof dev.DevServicesError)) throw e;
          log.push(`App Groups for ${name} were skipped: ${e.message}`);
        }
      };
      await assignGroups(appId.id, bundleId);
      // Development: Apple's team profile for the App ID. Ad Hoc (paid teams): a profile created for the registered devices.
      let adhocCertResource: string | null = null;
      let adhocDevices: string[] = [];
      const getProfile = async (app: dev.AppId, finalId: string): Promise<{ id: string; data: Buffer }> => {
        if (!adhoc) return dev.downloadTeamProfile(s, teamId, app.id);
        if (!adhocCertResource) {
          const certs = await dev.listCertificates(s, teamId, 'IOS_DISTRIBUTION');
          const mine = certs.find((c) => String(c.serialNumber ?? '').toUpperCase().replace(/^0+/, '') === this.serialOf(user, certificateId));
          if (!mine?.id) throw conflict('Apple does not list the distribution certificate Vesper holds. Create a new one by enabling "revoke existing Vesper certificates".');
          adhocCertResource = mine.id;
        }
        if (!adhocDevices.length) {
          const devs = await dev.listDeviceResources(s, teamId);
          if (!devs.size) throw badRequest('No enabled iPhone is registered with this Apple ID, so an Ad Hoc profile would be empty.');
          adhocDevices = [...devs.values()];
          log.push(`Ad Hoc profiles cover ${adhocDevices.length} registered device${adhocDevices.length === 1 ? '' : 's'}`);
          if (input.udid && !devs.has(input.udid.toLowerCase())) throw conflict('The selected iPhone is not an enabled device of this team yet; Apple may need a moment after registering it. Try again.');
        }
        const resource = await dev.findBundleIdResource(s, teamId, finalId);
        if (!resource) throw conflict(`Apple does not list the App ID ${finalId} through the distribution API yet. Try again in a minute.`);
        const name = `Vesper AdHoc ${finalId}`.slice(0, 60) + ` ${Date.now().toString(36)}`;
        log.push(`Creating an Ad Hoc profile for ${finalId}`);
        return dev.createAdHocProfile(s, teamId, { name, bundleIdResourceId: resource, certificateIds: [adhocCertResource], deviceIds: adhocDevices });
      };
      const prof = await getProfile(appId, bundleId);
      const profileId = importFor(input.appName, prof.data);

      // Each app extension needs an App ID and a profile of its own (this is what SideStore does). The extension's
      // final ID is the app's final ID plus whatever followed the original ID, which is what renaming does too.
      const extensionProfileIds: number[] = [];
      const skippedExtensions: string[] = [];
      let limitHit = false;
      for (const ext of input.extensionIds ?? []) {
        const finalId = ext === input.bundleId || ext.startsWith(`${input.bundleId}.`) ? bundleId + ext.slice(input.bundleId.length) : null;
        if (!finalId || finalId === bundleId) {
          skippedExtensions.push(ext);
          continue;
        }
        if (limitHit) {
          skippedExtensions.push(ext);
          continue;
        }
        try {
          let extApp = appIds.find((x) => x.bundleId === finalId);
          if (!extApp) {
            extApp = await dev.addAppId(s, teamId, `${input.appName} ${finalId.slice(bundleId.length + 1)}`, finalId);
            log.push(`Created App ID ${finalId}`);
          }
          await assignGroups(extApp.id, finalId);
          const extProf = await getProfile(extApp, finalId);
          extensionProfileIds.push(importFor(finalId.slice(bundleId.length + 1) || 'Extension', extProf.data));
        } catch (e) {
          if (!(e instanceof dev.DevServicesError)) throw e;
          if (e.kind === 'limit') limitHit = true;
          log.push(`Extension ${finalId} was left out: ${e.message}`);
          skippedExtensions.push(ext);
        }
      }
      const parsed = parseProfile(prof.data);
      audit(this.db, { id: user.id, username: user.username }, 'apple.provisioned', { type: 'apple_account', id }, { bundleId, certificateId, profileId, distribution: adhoc ? 'adhoc' : 'development' });
      return {
        certificateId,
        profileId,
        extensionProfileIds,
        skippedExtensions,
        bundleId,
        teamId,
        distribution: adhoc ? 'adhoc' : 'development',
        profileExpires: parsed.expires?.getTime() ?? null,
        resignBy: parsed.expires?.getTime() ?? null,
        appIdsUsed: appIds.length + (log.some((l) => l.startsWith('Created App ID')) ? 1 : 0),
        limits: r.team_type === 'free' ? FREE_ACCOUNT_LIMITS : null,
        log,
      };
    });
  }

  /** Serial of a stored certificate in the form Apple reports it, for matching against Apple's list. */
  private serialOf(user: SessionUser, certificateId: number): string {
    const row = this.db.get('SELECT serial FROM certificates WHERE id = ? AND owner_id = ?', certificateId, user.id);
    return String(row?.serial ?? '').toUpperCase().replace(/^0+/, '');
  }

  private async ensureCertificate(user: SessionUser, s: dev.DevSession, r: Row, revokeExisting: boolean, log: string[], kind: dev.CertificateKind = 'IOS_DEVELOPMENT'): Promise<number> {
    const label = kind === 'IOS_DISTRIBUTION' ? 'distribution' : 'development';
    const cnLike = kind === 'IOS_DISTRIBUTION' ? '%Distribution%' : '%Develop%';
    const machineName = `Vesper-${os.hostname()}`.slice(0, 40);
    // Reuse a certificate created earlier for this team if Apple still lists it and it has not expired.
    const remote = await dev.listCertificates(s, r.team_id, kind);
    const remoteSerials = new Set(remote.map((c) => (c.serialNumber ?? '').toUpperCase().replace(/^0+/, '')));
    const local = this.db.all(
      "SELECT id, serial FROM certificates WHERE owner_id = ? AND scope = 'personal' AND team_id = ? AND not_after > ? AND revocation_status != 'revoked' AND has_private_key = 1 AND common_name LIKE ? ORDER BY not_after DESC",
      user.id, r.team_id, Date.now() + 3600_000, cnLike,
    );
    for (const c of local) if (remoteSerials.has(String(c.serial ?? '').toUpperCase().replace(/^0+/, ''))) return c.id;

    const { csrPem, privateKeyPem } = dev.createCsr('Vesper');
    let cert: dev.DevCertificate;
    try {
      cert = kind === 'IOS_DISTRIBUTION' ? await dev.createDistributionCertificate(s, r.team_id, csrPem) : await dev.submitCsr(s, r.team_id, csrPem, machineName);
    } catch (e) {
      if (!revokeExisting) {
        throw conflict(
          `Apple did not issue a new ${label} certificate (${(e as Error).message}). Accounts allow only a few active ${label} certificates. Retry with "revoke existing Vesper certificates" enabled, or revoke one in the account's certificate list.`,
        );
      }
      const ours = remote.filter((c) => c.machineName === machineName && c.id);
      if (!ours.length) throw conflict('Apple did not issue a certificate and no certificate created by this Vesper server exists to revoke. Revoke one manually from the certificate list.');
      for (const c of ours) await dev.revokeCertificate(s, r.team_id, c.id!);
      log.push(`Revoked ${ours.length} earlier Vesper certificate(s)`);
      cert = kind === 'IOS_DISTRIBUTION' ? await dev.createDistributionCertificate(s, r.team_id, csrPem) : await dev.submitCsr(s, r.team_id, csrPem, machineName);
    }
    let der = cert.der;
    if (!der) {
      const again = (await dev.listCertificates(s, r.team_id, kind)).find((c) => c.serialNumber && cert.serialNumber && c.serialNumber === cert.serialNumber);
      der = again?.der ?? null;
    }
    if (!der) throw new HttpError(502, 'Apple issued a certificate but did not return its content', 'apple_error');
    log.push(`Created a ${label} certificate`);

    const password = crypto.randomBytes(18).toString('base64url');
    const fcert = forge.pki.certificateFromAsn1(forge.asn1.fromDer(der.toString('binary')));
    const p12asn = forge.pkcs12.toPkcs12Asn1(forge.pki.privateKeyFromPem(privateKeyPem), [fcert], password, { algorithm: 'aes256', friendlyName: 'Vesper Apple ID' });
    const p12 = Buffer.from(forge.asn1.toDer(p12asn).getBytes(), 'binary');
    try {
      const res = await this.ctx.credentials.importCertificate(user, { scope: 'personal', name: `Apple ID ${r.apple_id} (${r.team_id})`, p12, password, viaAppleId: true });
      return res.certificate.id;
    } catch (e) {
      if (e instanceof HttpError && e.status === 409) return (e.details as { existingId: number }).existingId;
      throw e;
    }
  }

  signOut(user: SessionUser, id: number) {
    this.ensure(user);
    this.row(user, id);
    this.db.run("UPDATE apple_accounts SET status = 'signed-out', secret = NULL, updated_at = ? WHERE id = ?", now(), id);
    audit(this.db, { id: user.id, username: user.username }, 'apple.sign_out', { type: 'apple_account', id });
  }

  remove(user: SessionUser, id: number) {
    this.ensure(user);
    this.row(user, id);
    this.db.run('DELETE FROM apple_accounts WHERE id = ?', id);
    audit(this.db, { id: user.id, username: user.username }, 'apple.account_removed', { type: 'apple_account', id });
  }

  /** Administrators only: counts for diagnostics, never secrets. */
  summary() {
    return {
      accounts: this.db.scalar('SELECT COUNT(*) FROM apple_accounts'),
      active: this.db.scalar("SELECT COUNT(*) FROM apple_accounts WHERE status = 'active'"),
      pendingLogins: this.pending.size,
    };
  }
}
