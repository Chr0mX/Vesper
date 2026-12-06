import crypto from 'node:crypto';
import { buildXmlPlist, isDict, parsePlistDict, type PlistDict, type PlistValue } from '../util/plist.js';
import { request } from './http.js';
import { xcodeClientInfo, type AnisetteHeaders } from './anisette.js';

/**
 * Apple GrandSlam (GSA) authentication: SRP-6a login, two-factor verification and app tokens.
 *
 * Ported from AltSign (ALTAppleAPI+Authentication.m) and icloud-auth (client.rs + its vendored
 * rustcrypto-srp). Where the two differ, the choice is noted. Not yet exercised against Apple
 * from this codebase.
 */

const GSA_ENDPOINT = 'https://gsa.apple.com/grandslam/GsService2';

// RFC 5054 2048-bit group, g = 2. Checked against the copy inside OpenSSL's libcrypto and for being a safe prime.
const N_HEX =
  'AC6BDB41324A9A9BF166DE5E1389582FAF72B6651987EE07FC3192943DB56050A37329CBB4A099ED8193E0757767A13DD52312AB4B03310DCD7F48A9DA04FD50E8083969EDB767B0CF6095179A163AB3661A05FBD5FAAAE82918A9962F0B93B855F97993EC975EEAA80D740ADBF4FF747359D041D5C33EA71D281E446B14773BCA97B43A23FB801676BD207A436C6481F1D2B9078717461A5B9D32E688F87748544523B524B0D57D5EA77A2775D2ECFA032CFBDBF52FB3786160279004E57AE6AF874E7303CE53299CCC041C7BC308D82A5698F3A8D0C38271AE35F8E9DBFBB694B5C803D89F7AE435DE236D525F54759B65E372FCD68EF20FA7111F9E4AFF73';
export const SRP_N = BigInt(`0x${N_HEX}`);
export const SRP_G = 2n;
const N_LEN = 256;

export class GsaError extends Error {
  constructor(
    message: string,
    readonly kind: 'credentials' | 'two-factor-code' | 'handshake' | 'server' | 'bad-response' | 'network',
    readonly code?: number,
  ) {
    super(message);
  }
}

// ------------------------------------------------------------------ SRP math

const sha256 = (...parts: Buffer[]) => {
  const h = crypto.createHash('sha256');
  for (const p of parts) h.update(p);
  return h.digest();
};

export function bigFrom(b: Buffer): bigint {
  return b.length ? BigInt(`0x${b.toString('hex')}`) : 0n;
}

/** Minimal big-endian encoding (no leading zero bytes), like num-bigint's to_bytes_be. */
export function bigTo(n: bigint): Buffer {
  let h = n.toString(16);
  if (h.length % 2) h = `0${h}`;
  return Buffer.from(h, 'hex');
}

function pad(b: Buffer, len = N_LEN): Buffer {
  return b.length >= len ? b : Buffer.concat([Buffer.alloc(len - b.length), b]);
}

export function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n;
  base %= mod;
  while (exp > 0n) {
    if (exp & 1n) result = (result * base) % mod;
    exp >>= 1n;
    base = (base * base) % mod;
  }
  return result;
}

export interface SrpClientState {
  a: bigint;
  A: Buffer;
}

export function srpStart(aBytes = crypto.randomBytes(32)): SrpClientState {
  // Retry until A has no leading zero byte, so padded and unpadded encodings of A agree.
  for (;;) {
    const a = bigFrom(aBytes);
    const A = bigTo(modPow(SRP_G, a, SRP_N));
    if (A.length === N_LEN) return { a, A };
    aBytes = crypto.randomBytes(32);
  }
}

/**
 * Client side of SRP-6a with Apple's options: x = H(s | H(":" | passwordKey)) (no username in x),
 * k = H(N | PAD(g)), u = H(A | B), K = H(S), M1 = H(H(N) xor H(g) | H(I) | s | A | B | K), M2 = H(A | M1 | K).
 * Byte encodings follow rustcrypto-srp as vendored by icloud-auth.
 */
export function srpProcess(state: SrpClientState, username: string, passwordKey: Buffer, salt: Buffer, Bbuf: Buffer) {
  const B = bigFrom(Bbuf);
  if (B % SRP_N === 0n) throw new GsaError('The server sent an invalid SRP value', 'handshake');
  const Nbytes = bigTo(SRP_N);
  const gPadded = pad(bigTo(SRP_G), Nbytes.length);
  const k = bigFrom(sha256(Nbytes, gPadded));
  const u = bigFrom(sha256(state.A, bigTo(B)));
  if (u === 0n) throw new GsaError('SRP scrambling parameter is zero', 'handshake');
  const x = bigFrom(sha256(salt, sha256(Buffer.from(':'), passwordKey)));
  const gx = modPow(SRP_G, x, SRP_N);
  const base = (SRP_N + B - ((k * gx) % SRP_N)) % SRP_N;
  const S = modPow(base, state.a + u * x, SRP_N);
  const K = sha256(bigTo(S));
  const hN = sha256(Nbytes);
  const hG = sha256(gPadded);
  const hx = Buffer.alloc(32);
  for (let i = 0; i < 32; i++) hx[i] = hN[i] ^ hG[i];
  const M1 = sha256(hx, sha256(Buffer.from(username, 'utf8')), salt, state.A, bigTo(B), K);
  const M2 = sha256(state.A, M1, K);
  return { K, M1, M2 };
}

/** s2k: PBKDF2 over the raw SHA-256 of the password; s2k_fo: over its lowercase hex. */
export function passwordKey(password: string, protocol: string, salt: Buffer, iterations: number): Buffer {
  if (protocol !== 's2k' && protocol !== 's2k_fo') throw new GsaError(`Unsupported password protocol "${protocol}"`, 'handshake');
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > 10_000_000) throw new GsaError('Invalid PBKDF2 iteration count from the server', 'bad-response');
  const digest = sha256(Buffer.from(password, 'utf8'));
  const input = protocol === 's2k' ? digest : Buffer.from(digest.toString('hex'), 'utf8');
  return crypto.pbkdf2Sync(input, salt, iterations, 32, 'sha256');
}

export function sessionKey(K: Buffer, label: string): Buffer {
  return crypto.createHmac('sha256', K).update(label, 'utf8').digest();
}

export function decryptSpd(K: Buffer, spd: Buffer): Buffer {
  const key = sessionKey(K, 'extra data key:');
  const iv = sessionKey(K, 'extra data iv:').subarray(0, 16);
  const d = crypto.createDecipheriv('aes-256-cbc', key, iv);
  return Buffer.concat([d.update(spd), d.final()]);
}

/** AES-256-GCM token envelope: "XYZ" | iv(16) | ciphertext | tag(16), with "XYZ" as associated data. */
export function decryptAppToken(sk: Buffer, et: Buffer): Buffer {
  if (et.length < 35 || et.subarray(0, 3).toString('latin1') !== 'XYZ') throw new GsaError('The app token has an unknown format', 'bad-response');
  const iv = et.subarray(3, 19);
  const tag = et.subarray(et.length - 16);
  const d = crypto.createDecipheriv('aes-256-gcm', sk, iv);
  d.setAAD(et.subarray(0, 3));
  d.setAuthTag(tag);
  return Buffer.concat([d.update(et.subarray(19, et.length - 16)), d.final()]);
}

/** Negotiation proof: HMAC("HMAC key:") over SHA-256 of "s2k,s2k_fo" | "|" sp "|" len·spd "|" len·sc "|". Lengths are 4-byte little endian. */
export function negProtoDigest(sp: string, spd: Buffer | null, sc: Buffer | null): Buffer {
  const h = crypto.createHash('sha256');
  const lenData = (b: Buffer) => {
    const l = Buffer.alloc(4);
    l.writeUInt32LE(b.length);
    h.update(l);
    h.update(b);
  };
  h.update('s2k,s2k_fo|');
  h.update('|');
  h.update(sp);
  h.update('|');
  if (spd) lenData(spd);
  h.update('|');
  if (sc) lenData(sc);
  h.update('|');
  return h.digest();
}

export function appTokensChecksum(sk: Buffer, adsid: string, apps: string[]): Buffer {
  const h = crypto.createHmac('sha256', sk);
  h.update('apptokens');
  h.update(adsid);
  for (const a of apps) h.update(a);
  return h.digest();
}

// ------------------------------------------------------------------ requests

export function cpd(a: AnisetteHeaders): PlistDict {
  // Values as icloud-auth sends them (strings); AltSign sends booleans for the first group.
  return {
    bootstrap: 'true', icscrec: 'true', loc: 'en_US', pbe: 'false', prkgen: 'true', svct: 'iCloud',
    'X-Apple-I-Client-Time': `${a.date.toISOString().slice(0, 19)}Z`,
    'X-Apple-Locale': 'en_US',
    'X-Apple-I-TimeZone': 'UTC',
    'X-Apple-I-MD': a.oneTimePassword,
    'X-Apple-I-MD-LU': a.localUserId,
    'X-Apple-I-MD-M': a.machineId,
    'X-Apple-I-MD-RINFO': a.routingInfo,
    'X-Mme-Device-Id': a.deviceId,
    'X-Apple-I-SRL-NO': a.serial,
  };
}

async function gsaPost(a: AnisetteHeaders, req: PlistDict): Promise<PlistDict> {
  const body = buildXmlPlist({ Header: { Version: '1.0.1' }, Request: req });
  let r;
  try {
    r = await request(GSA_ENDPOINT, {
      method: 'POST',
      body,
      timeoutMs: 30000,
      headers: { 'Content-Type': 'text/x-xml-plist', 'X-MMe-Client-Info': a.clientInfo, Accept: '*/*', 'User-Agent': 'akd/1.0 CFNetwork/978.0.7 Darwin/18.7.0' },
    });
  } catch (e) {
    throw new GsaError(`Apple sign-in service unreachable: ${(e as Error).message}`, 'network');
  }
  if (r.status === 503) throw new GsaError('Apple answered HTTP 503. This can be rate limiting or an Anisette problem; wait and retry, or try another Anisette server.', 'server', 503);
  let parsed: PlistDict;
  try {
    parsed = parsePlistDict(r.body);
  } catch {
    throw new GsaError(`Apple answered HTTP ${r.status} with an unreadable body`, 'bad-response');
  }
  const resp = parsed.Response;
  if (!isDict(resp)) throw new GsaError('Apple answered without a Response dictionary', 'bad-response');
  checkStatus(isDict(resp.Status) ? resp.Status : resp);
  return resp;
}

function checkStatus(status: PlistDict) {
  const ec = Number(status.ec ?? 0);
  if (ec === 0) return;
  const em = typeof status.em === 'string' ? status.em : 'Unknown error';
  if (ec === -22406) throw new GsaError('Incorrect Apple ID or password', 'credentials', ec);
  if (ec === -21669) throw new GsaError('Incorrect verification code', 'two-factor-code', ec);
  if (ec === -20209) throw new GsaError(`This Apple ID is locked: ${em}`, 'credentials', ec);
  throw new GsaError(`${em} (${ec})`, 'server', ec);
}

const data = (v: PlistValue | undefined, name: string): Buffer => {
  if (!Buffer.isBuffer(v)) throw new GsaError(`Apple's answer lacks ${name}`, 'bad-response');
  return v;
};
const text = (v: PlistValue | undefined, name: string): string => {
  if (typeof v !== 'string') throw new GsaError(`Apple's answer lacks ${name}`, 'bad-response');
  return v;
};

export type LoginOutcome =
  | { state: 'authenticated'; adsid: string; idmsToken: string; sk: Buffer; c: Buffer }
  | { state: 'needs-trusted-device'; adsid: string; idmsToken: string }
  | { state: 'needs-sms'; adsid: string; idmsToken: string };

export async function srpLogin(appleId: string, password: string, a: AnisetteHeaders): Promise<LoginOutcome> {
  const st = srpStart();
  const init = await gsaPost(a, { A2k: st.A, ps: ['s2k', 's2k_fo'], cpd: cpd(a), u: appleId, o: 'init' });
  const sp = text(init.sp, 'sp');
  const c = text(init.c, 'c');
  const salt = data(init.s, 's');
  const B = data(init.B, 'B');
  const iterations = Number(init.i);
  const key = passwordKey(password, sp, salt, iterations);
  const { K, M1, M2 } = srpProcess(st, appleId, key, salt, B);

  const complete = await gsaPost(a, { c, M1, cpd: cpd(a), u: appleId, o: 'complete' });
  const serverM2 = data(complete.M2, 'M2');
  if (serverM2.length !== M2.length || !crypto.timingSafeEqual(serverM2, M2)) throw new GsaError('Apple could not prove knowledge of the session key (M2 mismatch)', 'handshake');
  const spd = data(complete.spd, 'spd');
  const sc = Buffer.isBuffer(complete.sc) ? complete.sc : null;
  const np = data(complete.np, 'np');
  const expected = crypto.createHmac('sha256', sessionKey(K, 'HMAC key:')).update(negProtoDigest(sp, spd, sc)).digest();
  if (np.length !== 32 || !crypto.timingSafeEqual(np, expected)) throw new GsaError('The negotiation proof from Apple did not verify', 'handshake');

  let dict: PlistDict;
  try {
    dict = parsePlistDict(decryptSpd(K, spd));
  } catch {
    throw new GsaError('The session data from Apple could not be decrypted', 'handshake');
  }
  const adsid = text(dict.adsid, 'adsid');
  const idmsToken = text(dict.GsIdmsToken, 'GsIdmsToken');
  const status = isDict(complete.Status) ? complete.Status : {};
  const au = typeof status.au === 'string' ? status.au : null;
  if (au === 'trustedDeviceSecondaryAuth') return { state: 'needs-trusted-device', adsid, idmsToken };
  if (au === 'secondaryAuth') return { state: 'needs-sms', adsid, idmsToken };
  if (au) throw new GsaError(`Apple requires an authentication step this server does not support (${au})`, 'server');
  return { state: 'authenticated', adsid, idmsToken, sk: data(dict.sk, 'sk'), c: data(dict.c, 'c') };
}

function twoFactorHeaders(a: AnisetteHeaders, adsid: string, idmsToken: string, sms: boolean): Record<string, string> {
  const h: Record<string, string> = {
    'X-Apple-I-MD-M': a.machineId,
    'X-Apple-I-MD': a.oneTimePassword,
    'X-Apple-I-MD-LU': a.localUserId,
    'X-Apple-I-MD-RINFO': a.routingInfo,
    'X-Mme-Device-Id': a.deviceId,
    'X-MMe-Client-Info': xcodeClientInfo(a.clientInfo),
    'X-Apple-I-Client-Time': `${a.date.toISOString().slice(0, 19)}Z`,
    'X-Apple-Locale': 'en_US',
    'X-Apple-I-TimeZone': 'UTC',
    'X-Apple-I-SRL-NO': a.serial,
    'X-Apple-App-Info': 'com.apple.gs.xcode.auth',
    'X-Xcode-Version': '11.2 (11B41)',
    'User-Agent': 'Xcode',
    'Accept-Language': 'en-us',
    'X-Apple-Identity-Token': Buffer.from(`${adsid}:${idmsToken}`).toString('base64'),
    Loc: 'en_US',
  };
  if (!sms) {
    h['Content-Type'] = 'text/x-xml-plist';
    h.Accept = 'text/x-xml-plist';
  }
  return h;
}

/** Asks Apple to push a code to the user's trusted devices. */
export async function requestTrustedDeviceCode(a: AnisetteHeaders, adsid: string, idmsToken: string) {
  const r = await request('https://gsa.apple.com/auth/verify/trusteddevice', { headers: twoFactorHeaders(a, adsid, idmsToken, false), timeoutMs: 20000 });
  if (r.status >= 400) throw new GsaError(`Apple refused to send a verification code (HTTP ${r.status})`, 'server', r.status);
}

export async function validateTrustedDeviceCode(a: AnisetteHeaders, adsid: string, idmsToken: string, code: string) {
  const r = await request('https://gsa.apple.com/grandslam/GsService2/validate', {
    headers: { ...twoFactorHeaders(a, adsid, idmsToken, false), 'security-code': code },
    timeoutMs: 20000,
  });
  let dict: PlistDict;
  try {
    dict = parsePlistDict(r.body);
  } catch {
    throw new GsaError(`Apple answered HTTP ${r.status} to the code check with an unreadable body`, 'bad-response');
  }
  checkStatus(isDict(dict.Status) ? dict.Status : dict);
}

export interface TrustedPhone {
  id: number;
  numberWithDialCode: string;
  lastTwoDigits: string;
}

export async function listTrustedPhones(a: AnisetteHeaders, adsid: string, idmsToken: string): Promise<TrustedPhone[]> {
  const r = await request('https://gsa.apple.com/auth', { headers: { ...twoFactorHeaders(a, adsid, idmsToken, true), Accept: 'application/json' }, timeoutMs: 20000 });
  try {
    const j = JSON.parse(r.body.toString('utf8')) as { trustedPhoneNumbers?: { id: number; numberWithDialCode: string; lastTwoDigits: string }[] };
    return (j.trustedPhoneNumbers ?? []).filter((p) => Number.isInteger(p.id)).map((p) => ({ id: p.id, numberWithDialCode: String(p.numberWithDialCode ?? ''), lastTwoDigits: String(p.lastTwoDigits ?? '') }));
  } catch {
    throw new GsaError(`Apple answered HTTP ${r.status} without a list of trusted phone numbers`, 'bad-response');
  }
}

export async function sendSmsCode(a: AnisetteHeaders, adsid: string, idmsToken: string, phoneId: number) {
  const r = await request('https://gsa.apple.com/auth/verify/phone/', {
    method: 'PUT',
    headers: { ...twoFactorHeaders(a, adsid, idmsToken, true), 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ phoneNumber: { id: phoneId }, mode: 'sms' }),
    timeoutMs: 20000,
  });
  if (r.status < 200 || r.status >= 300) throw new GsaError(`Apple refused to send the SMS code (HTTP ${r.status})`, 'server', r.status);
}

export async function verifySmsCode(a: AnisetteHeaders, adsid: string, idmsToken: string, phoneId: number, code: string) {
  const r = await request('https://gsa.apple.com/auth/verify/phone/securitycode', {
    method: 'POST',
    headers: { ...twoFactorHeaders(a, adsid, idmsToken, true), 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ phoneNumber: { id: phoneId }, mode: 'sms', securityCode: { code } }),
    timeoutMs: 20000,
  });
  if (r.status !== 200) throw new GsaError('Incorrect verification code', 'two-factor-code', r.status);
}

/** Exchanges the GrandSlam session for the Xcode developer-services token. */
export async function fetchXcodeToken(a: AnisetteHeaders, adsid: string, idmsToken: string, sk: Buffer, c: Buffer): Promise<{ token: string; expiry: number | null }> {
  const app = 'com.apple.gs.xcode.auth';
  const resp = await gsaPost(a, { u: adsid, app: [app], c, t: idmsToken, checksum: appTokensChecksum(sk, adsid, [app]), cpd: cpd(a), o: 'apptokens' });
  const et = data(resp.et, 'et');
  let dict: PlistDict;
  try {
    dict = parsePlistDict(decryptAppToken(sk, et));
  } catch (e) {
    if (e instanceof GsaError) throw e;
    throw new GsaError('The app token from Apple could not be decrypted', 'handshake');
  }
  const t = isDict(dict.t) ? dict.t[app] : undefined;
  if (!isDict(t) || typeof t.token !== 'string') throw new GsaError('Apple returned no developer token', 'bad-response');
  const expiry = t.expiry === undefined ? null : Number(t.expiry);
  return { token: t.token, expiry: Number.isFinite(expiry) ? expiry : null };
}
