import crypto from 'node:crypto';
import { isDict, parsePlistDict, plistToJson, type PlistDict, type PlistValue } from '../util/plist.js';
import { body, children, readTlv } from '../util/der.js';
import { errInfo, logger } from '../diag.js';

const log = logger('signing');

export interface ProvisioningProfile {
  raw: Buffer;
  plist: PlistDict;
  name: string;
  uuid: string;
  teamId: string;
  teamName: string;
  appIdName: string;
  applicationIdentifier: string;
  /** Bundle ID pattern without the team prefix, e.g. "com.example.*" or "*" */
  bundlePattern: string;
  created: Date | null;
  expires: Date | null;
  devices: string[];
  provisionsAllDevices: boolean;
  type: 'development' | 'ad-hoc' | 'enterprise' | 'app-store' | 'unknown';
  entitlements: PlistDict;
  certificates: Buffer[];
  certificateSha1s: string[];
}

/** Pulls the signed plist out of the CMS envelope by walking the DER (no signature check here). */
export function extractProfilePlist(data: Buffer): Buffer {
  try {
    const ci = readTlv(data, 0);
    const [, content] = children(data, ci); // contentType, [0]
    const sd = children(data, content)[0];
    const sdKids = children(data, sd);
    const encap = sdKids[2];
    const encapKids = children(data, encap);
    const explicit = encapKids[1];
    const oct = children(data, explicit)[0];
    if (oct.tag === 0x04) return Buffer.from(body(data, oct));
    if (oct.tag === 0x24) return Buffer.concat(children(data, oct).map((c) => body(data, c)));
  } catch (e) {
    log.warn('the profile CMS wrapper could not be parsed; falling back to scanning for the plist', { err: errInfo(e).message });
  }
  const text = data.toString('latin1');
  const start = text.indexOf('<?xml');
  const end = text.indexOf('</plist>');
  if (start < 0 || end < 0) throw new Error('Not a provisioning profile');
  return data.subarray(start, end + '</plist>'.length);
}

function str(v: PlistValue | undefined): string {
  return typeof v === 'string' ? v : '';
}

export function parseProfile(data: Buffer): ProvisioningProfile {
  const plist = parsePlistDict(extractProfilePlist(data));
  const ent = isDict(plist.Entitlements) ? plist.Entitlements : {};
  const teamId = Array.isArray(plist.TeamIdentifier) ? str(plist.TeamIdentifier[0]) : '';
  const appId = str(ent['application-identifier']);
  const certificates = Array.isArray(plist.DeveloperCertificates) ? plist.DeveloperCertificates.filter(Buffer.isBuffer) : [];
  const devices = Array.isArray(plist.ProvisionedDevices) ? plist.ProvisionedDevices.map(String) : [];
  const allDevices = plist.ProvisionsAllDevices === true;
  const getTaskAllow = ent['get-task-allow'] === true;
  const type: ProvisioningProfile['type'] = allDevices
    ? 'enterprise'
    : devices.length
      ? getTaskAllow ? 'development' : 'ad-hoc'
      : 'app-store';
  if (!appId || !teamId) throw new Error('The profile has no application-identifier or team identifier');
  return {
    raw: data,
    plist,
    name: str(plist.Name),
    uuid: str(plist.UUID),
    teamId,
    teamName: str(plist.TeamName),
    appIdName: str(plist.AppIDName),
    applicationIdentifier: appId,
    bundlePattern: appId.startsWith(`${teamId}.`) ? appId.slice(teamId.length + 1) : appId.slice(appId.indexOf('.') + 1),
    created: plist.CreationDate instanceof Date ? plist.CreationDate : null,
    expires: plist.ExpirationDate instanceof Date ? plist.ExpirationDate : null,
    devices,
    provisionsAllDevices: allDevices,
    type,
    entitlements: ent,
    certificates,
    certificateSha1s: certificates.map((c) => crypto.createHash('sha1').update(c).digest('hex').toUpperCase()),
  };
}

export function bundleIdMatches(pattern: string, bundleId: string): boolean {
  if (pattern === '*') return true;
  if (pattern.endsWith('.*')) return bundleId.startsWith(pattern.slice(0, -1));
  if (pattern.endsWith('*')) return bundleId.startsWith(pattern.slice(0, -1));
  return pattern === bundleId;
}

export function profileSummary(p: ProvisioningProfile) {
  return {
    name: p.name, uuid: p.uuid, teamId: p.teamId, teamName: p.teamName, appIdName: p.appIdName,
    applicationIdentifier: p.applicationIdentifier, bundlePattern: p.bundlePattern,
    created: p.created?.toISOString() ?? null, expires: p.expires?.toISOString() ?? null,
    devices: p.devices, provisionsAllDevices: p.provisionsAllDevices, type: p.type,
    entitlements: plistToJson(p.entitlements), certificateSha1s: p.certificateSha1s,
  };
}
