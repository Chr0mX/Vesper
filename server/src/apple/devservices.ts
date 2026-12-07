import crypto from 'node:crypto';
import zlib from 'node:zlib';
import forge from 'node-forge';
import { buildXmlPlist, isDict, parsePlistDict, type PlistDict, type PlistValue } from '../util/plist.js';
import { request, type HttpResult } from './http.js';
import { xcodeClientInfo, type AnisetteHeaders } from './anisette.js';

/**
 * Apple developer services as used by Xcode for free and paid accounts.
 * Endpoints, parameters and result codes are taken from AltSign's ALTAppleAPI.m (protocol QH65B2,
 * client ID XABBG36SBA). Not yet exercised against Apple from this codebase.
 */

const PROTOCOL_VERSION = 'QH65B2';
const CLIENT_ID = 'XABBG36SBA';
const BASE = `https://developerservices2.apple.com/services/${PROTOCOL_VERSION}/`;
const SERVICES_BASE = 'https://developerservices2.apple.com/services/v1/';

export class DevServicesError extends Error {
  constructor(message: string, readonly resultCode: number | null, readonly kind: string = 'unknown') {
    super(message);
  }
}

export interface DevSession {
  dsid: string;
  authToken: string;
  anisette: AnisetteHeaders;
}

export interface Team {
  id: string;
  name: string;
  type: 'free' | 'individual' | 'organization' | 'unknown';
}

export interface Device {
  id: string;
  name: string;
  udid: string;
  deviceClass: string;
}

export interface DevCertificate {
  id: string | null;
  serialNumber: string | null;
  name: string | null;
  machineName: string | null;
  machineId: string | null;
  der: Buffer | null;
}

export interface AppId {
  id: string;
  name: string;
  bundleId: string;
  features: PlistDict;
  expirationDate: Date | null;
}

function headers(s: DevSession, extra: Record<string, string>): Record<string, string> {
  const a = s.anisette;
  return {
    ...extra,
    'User-Agent': 'Xcode',
    'Accept-Encoding': 'identity',
    'Accept-Language': 'en-us',
    'X-Apple-App-Info': 'com.apple.gs.xcode.auth',
    'X-Xcode-Version': '11.2 (11B41)',
    'X-Apple-I-Identity-Id': s.dsid,
    'X-Apple-GS-Token': s.authToken,
    'X-Apple-I-MD-M': a.machineId,
    'X-Apple-I-MD': a.oneTimePassword,
    'X-Apple-I-MD-LU': a.localUserId,
    'X-Apple-I-MD-RINFO': a.routingInfo,
    'X-Mme-Device-Id': a.deviceId,
    'X-MMe-Client-Info': xcodeClientInfo(a.clientInfo),
    'X-Apple-I-Client-Time': `${a.date.toISOString().slice(0, 19)}Z`,
    'X-Apple-Locale': 'en_US',
    'X-Apple-I-Locale': 'en_US',
    'X-Apple-I-TimeZone': 'UTC',
  };
}

const RESULT_MESSAGES: Record<string, Record<number, [string, string]>> = {
  'ios/addDevice.action': { 35: ['This device could not be registered (invalid UDID or already registered)', 'device'] },
  'ios/submitDevelopmentCSR.action': { 3250: ['Apple rejected the certificate request', 'certificate'] },
  'ios/addAppId.action': {
    35: ['Invalid App ID name', 'app-id'],
    9120: ['The maximum number of App IDs for this account has been reached. Free accounts can create a limited number of App IDs per week; wait or reuse an existing one.', 'limit'],
    9401: ['This bundle identifier is not available (registered by another team)', 'app-id'],
    9412: ['Invalid bundle identifier', 'app-id'],
  },
  'ios/downloadTeamProvisioningProfile.action': {
    8201: ['The App ID does not exist', 'app-id'],
    8220: ['This Apple ID has no iPhone registered, and Apple will not make a profile without one. Add the iPhone with its UDID (Get UDID from an iPhone), then try again.', 'device'],
  },
  'ios/deleteProvisioningProfile.action': { 35: ['Invalid provisioning profile identifier', 'profile'], 8101: ['The provisioning profile does not exist', 'profile'] },
};

/** Decompresses the body if Apple compressed it anyway. */
function plainBody(r: HttpResult): Buffer {
  const enc = String(r.headers['content-encoding'] ?? '').toLowerCase();
  const limit = { maxOutputLength: 16 << 20 };
  if (enc === 'gzip' || enc === 'x-gzip') return zlib.gunzipSync(r.body, limit);
  if (enc === 'deflate') return zlib.inflateSync(r.body, limit);
  if (enc === 'br') return zlib.brotliDecompressSync(r.body, limit);
  return r.body;
}

/**
 * Parses an answer as a property list (XML or binary) or, failing that, as JSON. When nothing fits,
 * the error and the server log say what arrived (type, encoding, size, element names), never its content.
 */
function readBody(action: string, r: HttpResult): PlistDict {
  let body = r.body;
  try {
    body = plainBody(r);
    return parsePlistDict(body);
  } catch (plistError) {
    try {
      const j = JSON.parse(body.toString('utf8')) as unknown;
      if (j && typeof j === 'object' && !Array.isArray(j)) return j as PlistDict;
    } catch {
      /* not JSON either */
    }
    const text = body.toString('latin1');
    const tags = [...text.matchAll(/<\/?([A-Za-z][\w:-]*)/g)].slice(0, 12).map((m) => m[1]).join(' ');
    const facts = `HTTP ${r.status}, content-type ${r.headers['content-type'] ?? 'none'}, encoding ${r.headers['content-encoding'] ?? 'none'}, ${r.body.length} bytes, starts with ${body.subarray(0, 6).toString('hex')}${tags ? `, tags: ${tags}` : ''}`;
    console.error(`[vesper] apple developer services ${action}: unreadable answer (${(plistError as Error).message}); ${facts}`);
    throw new DevServicesError(`Apple developer services answered HTTP ${r.status} with an unreadable body (${(plistError as Error).message}; ${facts})`, null, 'bad-response');
  }
}

async function send(s: DevSession, action: string, params: Record<string, PlistValue>, teamId?: string): Promise<PlistDict> {
  const body: PlistDict = { clientId: CLIENT_ID, protocolVersion: PROTOCOL_VERSION, requestId: crypto.randomUUID().toUpperCase(), ...(teamId ? { teamId } : {}), ...params };
  const r = await request(`${BASE}${action}?clientId=${CLIENT_ID}`, {
    method: 'POST',
    body: buildXmlPlist(body),
    headers: headers(s, { 'Content-Type': 'text/x-xml-plist', Accept: 'text/x-xml-plist' }),
    timeoutMs: 30000,
  });
  if (r.status === 503) throw new DevServicesError('Apple developer services answered HTTP 503 (unavailable or rate limited)', null, 'unavailable');
  if (r.status === 401 || r.status === 403) throw new DevServicesError('Apple rejected the session; sign in to the Apple ID again', null, 'session');
  const dict = readBody(action, r);
  const code = Number(dict.resultCode ?? 0);
  if (code === 1100 || (code !== 0 && /session has expired|please log in/i.test(String(dict.userString ?? dict.resultString ?? '')))) {
    throw new DevServicesError('Apple says the session expired; sign in to the Apple ID again', code, 'session');
  }
  if (code !== 0) {
    const known = RESULT_MESSAGES[action]?.[code];
    if (known) throw new DevServicesError(`${known[0]} (${code})`, code, known[1]);
    const msg = typeof dict.userString === 'string' ? dict.userString : typeof dict.resultString === 'string' ? dict.resultString : 'Unknown error';
    throw new DevServicesError(`${msg} (${code})`, code);
  }
  return dict;
}

async function sendServices(s: DevSession, method: string, path: string, teamId: string, query: Record<string, string> = {}, payload?: Record<string, unknown>): Promise<Record<string, unknown>> {
  const qs = new URLSearchParams({ teamId, ...query }).toString();
  const r = await request(`${SERVICES_BASE}${path}`, {
    method: 'POST',
    // For creating things the JSON:API document sits next to the query string. This placement is unverified against Apple.
    body: JSON.stringify({ ...(payload ?? {}), urlEncodedQueryParams: qs }),
    headers: headers(s, { 'Content-Type': 'application/vnd.api+json', Accept: 'application/vnd.api+json', 'X-HTTP-Method-Override': method }),
    timeoutMs: 30000,
  });
  if (r.status === 503) throw new DevServicesError('Apple developer services answered HTTP 503 (unavailable or rate limited)', null, 'unavailable');
  if (r.status === 401 || r.status === 403) throw new DevServicesError('Apple rejected the session; sign in to the Apple ID again', null, 'session');
  if (!r.body.length) return {};
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(r.body.toString('utf8'));
  } catch {
    throw new DevServicesError(`Apple developer services answered HTTP ${r.status} with a body that is not JSON`, null, 'bad-response');
  }
  if (Array.isArray(j.errors) && j.errors.length) {
    const e = j.errors[0] as Record<string, unknown>;
    throw new DevServicesError(`${String(e.detail ?? e.title ?? 'Request failed')} (HTTP ${r.status})`, null);
  }
  if (r.status >= 400) throw new DevServicesError(`Apple developer services answered HTTP ${r.status}`, null);
  return j;
}

const str = (v: PlistValue | undefined) => (typeof v === 'string' ? v : v === undefined ? null : String(v));

export async function viewDeveloper(s: DevSession) {
  const d = await send(s, 'viewDeveloper.action', {});
  const dev = d.developer;
  if (!isDict(dev)) throw new DevServicesError('Apple returned no developer record', null, 'bad-response');
  return {
    email: str(dev.email),
    personId: str(dev.personId),
    firstName: str(dev.firstName ?? dev.dsFirstName),
    lastName: str(dev.lastName ?? dev.dsLastName),
  };
}

export async function listTeams(s: DevSession): Promise<Team[]> {
  const d = await send(s, 'listTeams.action', {});
  const arr = Array.isArray(d.teams) ? d.teams : [];
  const teams: Team[] = [];
  for (const t of arr) {
    if (!isDict(t) || typeof t.teamId !== 'string' || typeof t.name !== 'string') continue;
    let type: Team['type'] = 'unknown';
    if (t.type === 'Company/Organization') type = 'organization';
    else if (t.type === 'Individual') {
      const m = Array.isArray(t.memberships) ? t.memberships : [];
      const first = m[0];
      type = m.length === 1 && isDict(first) && typeof first.name === 'string' && first.name.toLowerCase().includes('free') ? 'free' : 'individual';
    }
    teams.push({ id: t.teamId, name: t.name, type });
  }
  if (!teams.length) throw new DevServicesError('This Apple ID has no developer team. Sign in once at developer.apple.com to accept the agreement.', null, 'no-team');
  return teams;
}

export async function listDevices(s: DevSession, teamId: string): Promise<Device[]> {
  const d = await send(s, 'ios/listDevices.action', {}, teamId);
  return (Array.isArray(d.devices) ? d.devices : []).filter(isDict).map((x) => ({
    id: str(x.deviceId) ?? '', name: str(x.name) ?? '', udid: str(x.deviceNumber) ?? '', deviceClass: str(x.deviceClass) ?? 'iphone',
  }));
}

export async function addDevice(s: DevSession, teamId: string, name: string, udid: string): Promise<Device> {
  const d = await send(s, 'ios/addDevice.action', { deviceNumber: udid, name }, teamId);
  const x = d.device;
  if (!isDict(x)) throw new DevServicesError('Apple returned no device record', null, 'bad-response');
  return { id: str(x.deviceId) ?? '', name: str(x.name) ?? name, udid: str(x.deviceNumber) ?? udid, deviceClass: str(x.deviceClass) ?? 'iphone' };
}

/** Removes a device from the team. The action and its deviceId parameter are the ones SideStore's build contains; Apple may refuse for some accounts. */
export async function deleteDevice(s: DevSession, teamId: string, deviceId: string): Promise<void> {
  await send(s, 'ios/deleteDevice.action', { deviceId }, teamId);
}

function parseCert(dict: Record<string, unknown>): DevCertificate {
  const attrs = (dict.attributes && typeof dict.attributes === 'object' ? dict.attributes : dict) as Record<string, unknown>;
  let der: Buffer | null = null;
  if (Buffer.isBuffer(attrs.certContent)) der = attrs.certContent;
  else if (typeof attrs.certificateContent === 'string') der = Buffer.from(attrs.certificateContent, 'base64');
  return {
    id: typeof dict.id === 'string' ? dict.id : null,
    serialNumber: typeof (attrs.serialNumber ?? attrs.serialNum) === 'string' ? String(attrs.serialNumber ?? attrs.serialNum) : null,
    name: typeof attrs.name === 'string' ? attrs.name : null,
    machineName: typeof attrs.machineName === 'string' ? attrs.machineName : null,
    machineId: typeof attrs.machineId === 'string' ? attrs.machineId : null,
    der,
  };
}

export type CertificateKind = 'IOS_DEVELOPMENT' | 'IOS_DISTRIBUTION';

export async function listCertificates(s: DevSession, teamId: string, kind: CertificateKind = 'IOS_DEVELOPMENT'): Promise<DevCertificate[]> {
  const j = await sendServices(s, 'GET', 'certificates', teamId, { 'filter[certificateType]': kind });
  return (Array.isArray(j.data) ? j.data : []).map((x) => parseCert(x as Record<string, unknown>));
}

export async function revokeCertificate(s: DevSession, teamId: string, certId: string) {
  await sendServices(s, 'DELETE', `certificates/${encodeURIComponent(certId)}`, teamId);
}

/** RSA-2048 key and a SHA-1-signed CSR, as AltSign's ALTCertificateRequest builds them. */
export function createCsr(commonName = 'Vesper'): { csrPem: string; privateKeyPem: string } {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicExponent: 0x10001 });
  const privateKeyPem = privateKey.export({ type: 'pkcs1', format: 'pem' }) as string;
  const csr = forge.pki.createCertificationRequest();
  csr.publicKey = forge.pki.publicKeyFromPem(publicKey.export({ type: 'spki', format: 'pem' }) as string);
  csr.setSubject([
    { shortName: 'C', value: 'US' },
    { shortName: 'ST', value: 'CA' },
    { shortName: 'L', value: 'Los Angeles' },
    { shortName: 'O', value: commonName },
    { shortName: 'CN', value: commonName },
  ]);
  csr.sign(forge.pki.privateKeyFromPem(privateKeyPem), forge.md.sha1.create());
  return { csrPem: forge.pki.certificationRequestToPem(csr), privateKeyPem };
}

export async function submitCsr(s: DevSession, teamId: string, csrPem: string, machineName: string): Promise<DevCertificate> {
  const d = await send(s, 'ios/submitDevelopmentCSR.action', { csrContent: csrPem, machineId: crypto.randomUUID().toUpperCase(), machineName }, teamId);
  if (!isDict(d.certRequest)) throw new DevServicesError('Apple returned no certificate', null, 'bad-response');
  return parseCert(d.certRequest as Record<string, unknown>);
}

function parseAppId(x: PlistDict): AppId {
  const all = isDict(x.features) ? x.features : {};
  const enabled = Array.isArray(x.enabledFeatures) ? x.enabledFeatures.filter((f): f is string => typeof f === 'string') : [];
  const features: PlistDict = {};
  for (const f of enabled) if (f in all) features[f] = all[f];
  return { id: str(x.appIdId) ?? '', name: str(x.name) ?? '', bundleId: str(x.identifier) ?? '', features, expirationDate: x.expirationDate instanceof Date ? x.expirationDate : null };
}

export async function listAppIds(s: DevSession, teamId: string): Promise<AppId[]> {
  const d = await send(s, 'ios/listAppIds.action', {}, teamId);
  return (Array.isArray(d.appIds) ? d.appIds : []).filter(isDict).map(parseAppId);
}

export interface AppGroup {
  id: string;
  name: string;
  identifier: string;
}

function parseAppGroup(x: PlistDict): AppGroup {
  // Apple's own key for the group's ID is "applicationGroup" (the same keys SideStore's build contains).
  return { id: str(x.applicationGroup) ?? '', name: str(x.name) ?? '', identifier: str(x.identifier) ?? '' };
}

export async function listAppGroups(s: DevSession, teamId: string): Promise<AppGroup[]> {
  const d = await send(s, 'ios/listApplicationGroups.action', {}, teamId);
  return (Array.isArray(d.applicationGroupList) ? d.applicationGroupList : []).filter(isDict).map(parseAppGroup).filter((g) => g.id && g.identifier);
}

export async function addAppGroup(s: DevSession, teamId: string, name: string, identifier: string): Promise<AppGroup> {
  const clean = name.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9 ]/g, '').trim() || 'Group';
  const d = await send(s, 'ios/addApplicationGroup.action', { identifier, name: clean }, teamId);
  if (!isDict(d.applicationGroup)) throw new DevServicesError('Apple returned no App Group', null, 'bad-response');
  const g = parseAppGroup(d.applicationGroup);
  if (!g.id) throw new DevServicesError('Apple returned an App Group without an ID', null, 'bad-response');
  return g;
}

export async function assignAppGroups(s: DevSession, teamId: string, appIdId: string, groupIds: string[]): Promise<void> {
  await send(s, 'ios/assignApplicationGroupToAppId.action', { appIdId, applicationGroups: groupIds }, teamId);
}

export async function addAppId(s: DevSession, teamId: string, name: string, bundleId: string): Promise<AppId> {
  // Same sanitising as AltSign: diacritics folded, only letters, digits and spaces kept.
  const clean = name.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9 ]/g, '').trim() || 'App';
  const d = await send(s, 'ios/addAppId.action', { identifier: bundleId, name: clean }, teamId);
  if (!isDict(d.appId)) throw new DevServicesError('Apple returned no App ID', null, 'bad-response');
  return parseAppId(d.appId);
}

export async function deleteAppId(s: DevSession, teamId: string, appIdId: string) {
  await send(s, 'ios/deleteAppId.action', { appIdId }, teamId);
}

export async function downloadTeamProfile(s: DevSession, teamId: string, appIdId: string): Promise<{ id: string; data: Buffer }> {
  const d = await send(s, 'ios/downloadTeamProvisioningProfile.action', { appIdId }, teamId);
  const p = d.provisioningProfile;
  if (!isDict(p) || typeof p.provisioningProfileId !== 'string' || !Buffer.isBuffer(p.encodedProfile)) throw new DevServicesError('Apple returned no provisioning profile', null, 'bad-response');
  return { id: p.provisioningProfileId, data: p.encodedProfile };
}

export async function deleteProfile(s: DevSession, teamId: string, profileId: string) {
  await send(s, 'ios/deleteProvisioningProfile.action', { provisioningProfileId: profileId, teamId }, teamId);
}

// ---------------------------------------------------------------------------------------------------------------------
// Ad Hoc distribution (paid Apple Developer Program teams only).
//
// UNVERIFIED AGAINST APPLE. The request and response shapes below follow Apple's documented App Store Connect API
// (POST /v1/certificates, POST /v1/profiles, GET /v1/bundleIds, GET /v1/devices) and are sent through the same
// developerservices2 "services/v1" channel the certificate listing above already uses. Whether Apple accepts these
// calls with an Apple ID session, and where the JSON document must sit in the body, has not been tried. Every failure
// is therefore surfaced with Apple's own message and logged (without secrets) so the first live run shows the truth.
// ---------------------------------------------------------------------------------------------------------------------

/** Body for creating a distribution certificate from a CSR (App Store Connect CertificateCreateRequest). */
export function distributionCertificateRequest(csrPem: string): Record<string, unknown> {
  return { data: { type: 'certificates', attributes: { csrContent: csrPem, certificateType: 'IOS_DISTRIBUTION' } } };
}

/** Body for creating an Ad Hoc profile (App Store Connect ProfileCreateRequest). Pure so it can be tested without Apple. */
export function adHocProfileRequest(input: { name: string; bundleIdResourceId: string; certificateIds: string[]; deviceIds: string[] }): Record<string, unknown> {
  if (!input.certificateIds.length) throw new DevServicesError('An Ad Hoc profile needs at least one distribution certificate', null, 'bad-request');
  if (!input.deviceIds.length) throw new DevServicesError('An Ad Hoc profile needs at least one registered device', null, 'bad-request');
  return {
    data: {
      type: 'profiles',
      attributes: { name: input.name, profileType: 'IOS_APP_ADHOC' },
      relationships: {
        bundleId: { data: { type: 'bundleIds', id: input.bundleIdResourceId } },
        certificates: { data: input.certificateIds.map((id) => ({ type: 'certificates', id })) },
        devices: { data: input.deviceIds.map((id) => ({ type: 'devices', id })) },
      },
    },
  };
}

/** Reads a created or listed profile document; the content is base64 of the .mobileprovision. */
export function parseRestProfile(j: Record<string, unknown>): { id: string; name: string; data: Buffer } {
  const d = (Array.isArray(j.data) ? j.data[0] : j.data) as Record<string, unknown> | undefined;
  const a = d && typeof d.attributes === 'object' && d.attributes ? (d.attributes as Record<string, unknown>) : null;
  if (!d || !a || typeof d.id !== 'string' || typeof a.profileContent !== 'string') throw new DevServicesError('Apple returned no Ad Hoc profile content', null, 'bad-response');
  const data = Buffer.from(a.profileContent, 'base64');
  if (!data.length) throw new DevServicesError('Apple returned an empty Ad Hoc profile', null, 'bad-response');
  return { id: d.id, name: typeof a.name === 'string' ? a.name : '', data };
}

function restIds(j: Record<string, unknown>, pick: (attrs: Record<string, unknown>) => string | null): { id: string; key: string }[] {
  const out: { id: string; key: string }[] = [];
  for (const x of Array.isArray(j.data) ? j.data : []) {
    const d = x as Record<string, unknown>;
    const a = d.attributes && typeof d.attributes === 'object' ? (d.attributes as Record<string, unknown>) : {};
    const key = pick(a);
    if (typeof d.id === 'string' && key) out.push({ id: d.id, key });
  }
  return out;
}

export async function createDistributionCertificate(s: DevSession, teamId: string, csrPem: string): Promise<DevCertificate> {
  const j = await sendServices(s, 'POST', 'certificates', teamId, {}, distributionCertificateRequest(csrPem));
  const d = (Array.isArray(j.data) ? j.data[0] : j.data) as Record<string, unknown> | undefined;
  if (!d) throw new DevServicesError('Apple returned no distribution certificate', null, 'bad-response');
  return parseCert(d);
}

/** The App Store Connect resource ID of an App ID, which differs from the portal's appIdId. Null when Apple does not list it. */
export async function findBundleIdResource(s: DevSession, teamId: string, identifier: string): Promise<string | null> {
  const j = await sendServices(s, 'GET', 'bundleIds', teamId, { 'filter[identifier]': identifier, limit: '200' });
  return restIds(j, (a) => (typeof a.identifier === 'string' ? a.identifier : null)).find((x) => x.key === identifier)?.id ?? null;
}

/** Registered iOS devices as App Store Connect resource IDs keyed by lower-case UDID. */
export async function listDeviceResources(s: DevSession, teamId: string): Promise<Map<string, string>> {
  const j = await sendServices(s, 'GET', 'devices', teamId, { 'filter[platform]': 'IOS', 'filter[status]': 'ENABLED', limit: '200' });
  return new Map(restIds(j, (a) => (typeof a.udid === 'string' ? a.udid.toLowerCase() : null)).map((x) => [x.key, x.id]));
}

export async function createAdHocProfile(s: DevSession, teamId: string, input: { name: string; bundleIdResourceId: string; certificateIds: string[]; deviceIds: string[] }): Promise<{ id: string; data: Buffer }> {
  const j = await sendServices(s, 'POST', 'profiles', teamId, {}, adHocProfileRequest(input));
  const p = parseRestProfile(j);
  return { id: p.id, data: p.data };
}
