import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createZip, extractZip } from '../archive/zip.js';
import { findAppDir, inspectApp } from '../ipa/inspect.js';
import { customizeApp, type CustomizeOptions, type CustomizeReport } from '../ipa/customize.js';
import { parseProfile, bundleIdMatches, type ProvisioningProfile } from '../signing/profile.js';
import { CancelledError, findNestedBundles, signBundle, type BundleSignReport, type HashMode } from '../signing/signer.js';
import { verifyBundle, type BundleVerifyReport } from '../signing/verify.js';
import { analyzeDeb, analyzeDylib, findHookingProvider } from '../tweaks/analyze.js';
import { parseDeb } from '../tweaks/deb.js';
import { injectTweaks, type InjectItem, type InjectReport } from '../tweaks/inject.js';
import { isDict, parsePlistDict } from '../util/plist.js';
import { errInfo, fingerprint, logger, type Logger } from '../diag.js';

export type JobStage = 'queued' | 'preparing' | 'inspecting' | 'validating' | 'injecting' | 'customizing' | 'signing' | 'verifying' | 'packaging' | 'completed' | 'failed' | 'cancelled';
export const ACTIVE_STAGES: JobStage[] = ['preparing', 'inspecting', 'validating', 'injecting', 'customizing', 'signing', 'verifying', 'packaging'];
export const FINAL_STAGES: JobStage[] = ['completed', 'failed', 'cancelled'];

export interface JobOptions {
  profileIds: number[];
  customize?: CustomizeOptions & { iconPath?: string };
  tweakIds?: number[];
  injectWeak?: boolean;
  resolveWildcardAppId?: boolean;
  removeEntitlements?: string[];
  /** Delete app extensions that none of the selected profiles covers; iOS refuses to install an app that contains one. */
  dropUncoveredExtensions?: boolean;
  hashMode?: HashMode | 'auto';
  deviceUdid?: string;
  outputName?: string;
}

export interface PipelineInput {
  jobId: number;
  ipaPath: string;
  tempDir: string;
  outPath: string;
  key: { certDer: string; keyPem: string; chainDer: string[]; subjectCN: string; teamId: string; sha1: string };
  profiles: string[]; // base64 .mobileprovision files, main first
  options: JobOptions;
  tweaks: { id: number; label: string; kind: 'deb' | 'dylib'; path: string }[];
  runtime: { label: string; kind: 'deb' | 'dylib' | 'runtime'; path: string } | null;
  limits: { maxEntries: number; maxTotalBytes: number };
}

export interface JobReport {
  app: { name: string; bundleId: string; originalBundleId: string; version: string; build: string; minOs: string; archs: string[] } | null;
  outcome: { packaged: boolean; signed: boolean; verified: boolean; deviceTested: false };
  customize: CustomizeReport | null;
  injection: InjectReport | null;
  signing: BundleSignReport | null;
  verification: BundleVerifyReport | null;
  output: { size: number; sha256: string } | null;
  warnings: string[];
  timings: Record<string, number>;
}

export interface PipelineEvents {
  stage(stage: JobStage, progress: number, message: string): void;
  log(level: 'info' | 'warn' | 'error', message: string): void;
}

export class PipelineError extends Error {
  constructor(message: string, readonly report: JobReport, options?: { cause?: unknown }) {
    super(message, options);
  }
}

function emptyReport(): JobReport {
  return { app: null, outcome: { packaged: false, signed: false, verified: false, deviceTested: false }, customize: null, injection: null, signing: null, verification: null, output: null, warnings: [], timings: {} };
}

/** The Info.plist keys that decide installability, for the before/after lines. Reads only, never throws. */
function plistFacts(appDir: string): Record<string, unknown> {
  try {
    const i = parsePlistDict(fs.readFileSync(path.join(appDir, 'Info.plist')));
    return {
      id: i.CFBundleIdentifier,
      exe: i.CFBundleExecutable,
      minOS: i.MinimumOSVersion,
      uiSupportedDevices: Array.isArray(i.UISupportedDevices) ? i.UISupportedDevices.length : undefined,
      deviceFamily: i.UIDeviceFamily,
      version: i.CFBundleShortVersionString,
    };
  } catch (e) {
    return { unreadable: errInfo(e).message };
  }
}

/** Safe facts about a profile: names, counts and keys, never the profile itself or the device UDIDs. */
function profileFacts(p: ProvisioningProfile): Record<string, unknown> {
  return {
    name: p.name,
    uuid: p.uuid,
    type: p.type,
    team: p.teamId,
    appId: p.applicationIdentifier,
    pattern: p.bundlePattern,
    created: p.created?.toISOString(),
    expires: p.expires?.toISOString(),
    daysLeft: p.expires ? Math.round((p.expires.getTime() - Date.now()) / 86_400_000) : undefined,
    devices: p.devices.length,
    allDevices: p.provisionsAllDevices,
    certs: p.certificateSha1s.length,
    entitlementKeys: Object.keys(p.entitlements),
  };
}

/** The signing pipeline for one job. Runs inside a worker thread; everything here is synchronous or awaited in order. */
export async function runPipeline(input: PipelineInput, ev: PipelineEvents, isCancelled: () => boolean): Promise<JobReport> {
  const report = emptyReport();
  const o = input.options;
  const d: Logger = logger('pipeline', { job: input.jobId });
  const t0 = Date.now();
  let t = t0;
  const mark = (name: string) => {
    report.timings[name] = Date.now() - t;
    d.info(`step ${name} done`, { ms: report.timings[name], totalMs: Date.now() - t0 });
    t = Date.now();
  };
  const checkCancel = () => {
    if (isCancelled()) throw new CancelledError();
  };
  const fail = (msg: string): never => {
    d.error('pipeline check failed', { message: msg, totalMs: Date.now() - t0 });
    throw new PipelineError(msg, report);
  };
  const warn = (w: string) => {
    report.warnings.push(w);
    d.warn('pipeline warning', { message: w });
    ev.log('warn', w);
  };

  try {
    ev.stage('preparing', 0.02, 'Preparing an isolated working folder');
    fs.rmSync(input.tempDir, { recursive: true, force: true });
    const extractRoot = path.join(input.tempDir, 'ipa');
    fs.mkdirSync(extractRoot, { recursive: true });
    const profiles: ProvisioningProfile[] = input.profiles.map((b) => parseProfile(Buffer.from(b, 'base64')));
    if (!profiles.length) fail('No provisioning profile selected');
    d.info('inputs', { options: { hash: o.hashMode ?? 'auto', wildcard: o.resolveWildcardAppId ?? true, dropUncoveredExtensions: !!o.dropUncoveredExtensions, removeEntitlements: o.removeEntitlements ?? [], customizeKeys: Object.keys(o.customize ?? {}), tweakIds: o.tweakIds ?? [], deviceChecked: !!o.deviceUdid } });
    d.info('signing certificate', { subjectCN: input.key.subjectCN, team: input.key.teamId, sha1: input.key.sha1, chain: input.key.chainDer.length, certBytes: Buffer.from(input.key.certDer, 'base64').length });
    for (const [i, p] of profiles.entries()) {
      d.info(i === 0 ? 'profile (main)' : `profile (extra ${i})`, profileFacts(p));
      if (p.expires && p.expires.getTime() < Date.now() + 86_400_000) d.warn('profile expires within a day', { name: p.name, expires: p.expires.toISOString() });
      if (!p.certificateSha1s.includes(input.key.sha1.toUpperCase())) d.warn('profile does not list the signing certificate', { name: p.name, listed: p.certificateSha1s.length });
    }
    mark('prepare');

    // ---------------------------------------------------------- inspect
    ev.stage('inspecting', 0.05, 'Extracting and inspecting the IPA');
    const ex = await extractZip(input.ipaPath, extractRoot, { ...input.limits, shouldCancel: isCancelled });
    if (ex.skippedSymlinks.length) warn(`Skipped ${ex.skippedSymlinks.length} symbolic link(s) in the IPA: ${ex.skippedSymlinks.slice(0, 5).join(', ')}`);
    for (const name of fs.readdirSync(extractRoot)) if (name !== 'Payload') fs.rmSync(path.join(extractRoot, name), { recursive: true, force: true });
    const appDir = findAppDir(extractRoot);
    const inspection = inspectApp(appDir);
    for (const w of inspection.warnings) if (!/FairPlay/.test(w)) warn(w);
    if (inspection.encrypted) fail(`These executables are FairPlay-encrypted and cannot be signed or injected: ${inspection.encryptedBinaries.join(', ')}. Use a decrypted IPA.`);
    report.app = { name: inspection.appName, bundleId: inspection.bundleId, originalBundleId: inspection.bundleId, version: inspection.version, build: inspection.build, minOs: inspection.minOs, archs: inspection.archs };
    ev.log('info', `${inspection.appName} ${inspection.version} (${inspection.bundleId}), ${inspection.binaries.length} Mach-O files, ${inspection.extensions.length} extensions`);
    d.info('Info.plist before customization', plistFacts(appDir));
    d.info('IPA inspected', { files: ex.entries, bytes: ex.bytes, skippedSymlinks: ex.skippedSymlinks.length, encrypted: inspection.encrypted, machO: inspection.binaries.length, archs: inspection.archs, frameworks: inspection.frameworks.length, watchApps: inspection.watchApps.length, urlSchemes: inspection.urlSchemes.length, embeddedProfile: !!inspection.embeddedProfile, originalSignature: inspection.mainSignature.kind, minOs: inspection.minOs, supportedDevices: inspection.supportedDevices?.length ?? null, originalTeam: inspection.mainSignature.teamId });
    for (const x of inspection.extensions) d.info('extension found', { path: x.path, id: x.bundleId, point: x.extensionPoint });
    mark('inspect');
    checkCancel();

    // ---------------------------------------------------------- customize
    if (o.customize && Object.keys(o.customize).length) {
      ev.stage('customizing', 0.15, 'Applying customizations');
      const { iconPath, ...rest } = o.customize;
      const c: CustomizeOptions = { ...rest };
      if (iconPath) c.iconPng = fs.readFileSync(iconPath);
      d.info('customizing', { keys: Object.keys(rest), icon: !!iconPath });
      report.customize = customizeApp(appDir, c);
      for (const w of report.customize.warnings) warn(w);
      for (const ch of report.customize.changes) {
        ev.log('info', ch);
        d.info('customize change', { change: ch });
      }
      d.info('Info.plist after customization', plistFacts(appDir));
      mark('customize');
      checkCancel();
    }

    // ---------------------------------------------------------- inject
    if (o.tweakIds?.length) {
      ev.stage('injecting', 0.25, `Injecting ${o.tweakIds.length} tweak(s)`);
      const items: InjectItem[] = [];
      const limits = { maxEntries: 20000, maxTotalBytes: 512 * 1048576 };
      for (const tw of input.tweaks) {
        const data = fs.readFileSync(tw.path);
        d.info('tweak input', { label: tw.label, kind: tw.kind, bytes: data.length, sha: fingerprint(data) });
        if (tw.kind === 'deb') {
          const { analysis, parsed } = await analyzeDeb(data, limits);
          items.push({ label: tw.label, analysis, deb: parsed });
        } else {
          const name = path.basename(tw.label).endsWith('.dylib') ? path.basename(tw.label) : `${tw.label.replace(/[^A-Za-z0-9._-]/g, '_')}.dylib`;
          items.push({ label: tw.label, analysis: analyzeDylib(name, data), dylib: { name, data } });
        }
      }
      let runtime: { label: string; data: Buffer } | null = null;
      if (input.runtime) {
        const data = fs.readFileSync(input.runtime.path);
        if (input.runtime.path.endsWith('.deb')) {
          const provider = findHookingProvider(await parseDeb(data, limits));
          if (!provider) fail(`Runtime ${input.runtime.label} has no Substrate-compatible library`);
          runtime = { label: input.runtime.label, data: provider!.data };
        } else runtime = { label: input.runtime.label, data };
      }
      d.info('runtime', input.runtime ? { label: input.runtime.label, kind: input.runtime.kind, bytes: runtime?.data.length } : { none: true });
      const info = parsePlistDict(fs.readFileSync(path.join(appDir, 'Info.plist')));
      report.injection = injectTweaks(appDir, String(info.CFBundleExecutable), items, { weak: o.injectWeak ?? false, runtime, minOs: String(info.MinimumOSVersion ?? '14.0') });
      for (const w of report.injection.warnings) warn(w);
      ev.log('info', `Injected: ${report.injection.injected.join(', ')}`);
      d.info('injection result', { injected: report.injection.injected, installed: report.injection.installed.length, rewrites: report.injection.rewrites.length, warnings: report.injection.warnings.length });
      for (const r of report.injection.rewrites.slice(0, 40)) d.info('injection rewrite', { rewrite: r });
      d.info('Info.plist after injection', plistFacts(appDir));
      mark('inject');
      checkCancel();
    }

    // ---------------------------------------------------------- validate
    ev.stage('validating', 0.3, 'Validating certificate, profile and bundle identifiers');
    const info = parsePlistDict(fs.readFileSync(path.join(appDir, 'Info.plist')));
    const finalId = String(info.CFBundleIdentifier);
    report.app.bundleId = finalId;
    const main = profiles[0];
    if (!bundleIdMatches(main.bundlePattern, finalId)) fail(`Bundle ID ${finalId} is not covered by profile "${main.name}" (App ID ${main.applicationIdentifier})`);
    if (!main.certificateSha1s.includes(input.key.sha1.toUpperCase())) fail(`Profile "${main.name}" does not include the selected certificate`);
    if (main.teamId !== input.key.teamId) fail(`Profile team ${main.teamId} does not match certificate team ${input.key.teamId}`);
    if (main.expires && main.expires.getTime() < Date.now()) fail(`Profile "${main.name}" has expired`);
    if (o.deviceUdid && !main.provisionsAllDevices && main.type !== 'app-store' && !main.devices.map((d) => d.toLowerCase()).includes(o.deviceUdid.toLowerCase())) {
      warn(`Device ${o.deviceUdid} is not listed in profile "${main.name}"; installation on it will fail`);
    }
    if (!main.provisionsAllDevices && main.type !== 'app-store' && main.devices.length === 0) warn(`Profile "${main.name}" lists no devices, so it cannot be installed on any iPhone`);
    else if (!main.provisionsAllDevices && main.type !== 'app-store') {
      const n = main.devices.length;
      if (o.deviceUdid) d.info('the selected device is covered by the profile', { profile: main.name, devicesInProfile: n });
      else warn(`Profile "${main.name}" covers ${n} device${n === 1 ? '' : 's'}. Pick your iPhone when signing so Vesper can confirm its UDID is one of them`);
    }
    if (main.type === 'app-store') warn('This is an App Store distribution profile; apps signed with it cannot be installed directly on devices');
    const originalEnt = inspection.mainSignature.entitlements;
    if (originalEnt && typeof originalEnt === 'object') {
      const origKeys = Object.keys(originalEnt as object);
      d.info('entitlement diff (app asked for vs profile grants)', {
        appAsked: origKeys,
        profileGrants: Object.keys(main.entitlements),
        notGranted: origKeys.filter((k) => !(k in main.entitlements)),
        profileOnly: Object.keys(main.entitlements).filter((k) => !origKeys.includes(k)),
        requestedRemovals: o.removeEntitlements ?? [],
      });
    } else d.info('the app carries no readable entitlements', { present: !!originalEnt });
    if (originalEnt && typeof originalEnt === 'object') {
      const missing = Object.keys(originalEnt as object).filter((k) => !(k in main.entitlements) && !['get-task-allow', 'application-identifier', 'com.apple.developer.team-identifier', 'keychain-access-groups'].includes(k));
      if (missing.length) warn(`The app was built with entitlements the profile does not grant; related features may not work: ${missing.join(', ')}`);
    }
    if (isDict(info) && info.UISupportedDevices) warn('Info.plist restricts the app to specific device models (UISupportedDevices)');
    d.info('validation passed', { finalId, bundleIdChanged: finalId !== report.app.originalBundleId, mainProfile: main.name, deviceInProfile: o.deviceUdid ? main.devices.map((x) => x.toLowerCase()).includes(o.deviceUdid.toLowerCase()) : 'not checked' });
    mark('validate');
    checkCancel();

    const appexNow = findNestedBundles(appDir).bundles.filter((b) => b.rel.endsWith('.appex'));
    for (const b of appexNow) {
      const covering = profiles.find((p) => bundleIdMatches(p.bundlePattern, b.bundleId));
      d.info('extension coverage', { path: b.rel, id: b.bundleId, covered: !!covering, by: covering?.name ?? null, willRemove: !covering && !!o.dropUncoveredExtensions });
      if (!covering && !o.dropUncoveredExtensions) d.warn('extension is not covered by any profile and removal is off; iOS is likely to refuse the install', { path: b.rel, id: b.bundleId });
    }
    if (o.dropUncoveredExtensions) {
      for (const b of appexNow) {
        if (profiles.some((p) => bundleIdMatches(p.bundlePattern, b.bundleId))) continue;
        fs.rmSync(b.dir, { recursive: true, force: true });
        warn(`Removed extension ${b.rel} (${b.bundleId}): no selected profile covers it, and iOS refuses to install an app with an uncovered extension`);
      }
    }

    // ---------------------------------------------------------- sign
    ev.stage('signing', 0.35, 'Signing nested code and the app');
    const key = {
      certDer: Buffer.from(input.key.certDer, 'base64'),
      privateKey: crypto.createPrivateKey(input.key.keyPem),
      chainDer: input.key.chainDer.map((c) => Buffer.from(c, 'base64')),
      subjectCN: input.key.subjectCN,
      teamId: input.key.teamId,
    };
    d.info('signing', { hash: o.hashMode ?? 'auto', profiles: profiles.length });
    report.signing = signBundle(appDir, {
      key,
      profiles,
      hashMode: o.hashMode ?? 'auto',
      resolveWildcardAppId: o.resolveWildcardAppId ?? true,
      removeEntitlements: o.removeEntitlements ?? [],
      onProgress: (done, total, label) => ev.stage('signing', 0.35 + 0.4 * (done / Math.max(total, 1)), `Signing ${label}`),
      shouldCancel: isCancelled,
    });
    for (const w of report.signing.warnings) warn(w);
    for (const b of report.signing.bundles) {
      for (const c of b.entitlementChanges) ev.log('info', `${b.path}: ${c}`);
      d.info('bundle signed', { path: b.path || '(app)', id: b.bundleId, profile: b.profile, entitlementChanges: b.entitlementChanges });
    }
    d.info('signing finished', { binaries: report.signing.signedBinaries.length, bundles: report.signing.bundles.length, hashMode: report.signing.hashMode, warnings: report.signing.warnings.length });
    report.outcome.signed = true;
    mark('sign');
    checkCancel();

    // ---------------------------------------------------------- verify
    ev.stage('verifying', 0.78, 'Verifying every signature');
    report.verification = verifyBundle(appDir);
    d.info('verification result', { ok: report.verification.ok, errors: report.verification.errors.length, warnings: report.verification.warnings.length, binaries: report.verification.checkedBinaries, bundles: report.verification.checkedBundles, signerSha1: report.verification.signerSha1 });
    for (const e of report.verification.errors.slice(0, 50)) d.error('verification error', { message: e });
    for (const w of report.verification.warnings) warn(w);
    if (!report.verification.ok) fail(`Signature verification failed: ${report.verification.errors.slice(0, 10).join('; ')}`);
    if (report.verification.signerSha1?.toUpperCase() !== input.key.sha1.toUpperCase()) fail('The app signature does not chain to the selected certificate');
    report.outcome.verified = true;
    mark('verify');
    checkCancel();

    // ---------------------------------------------------------- package
    ev.stage('packaging', 0.85, 'Packaging the signed IPA');
    fs.mkdirSync(path.dirname(input.outPath), { recursive: true });
    const partial = `${input.outPath}.part`;
    await createZip({ root: extractRoot, compressionLevel: 6, shouldCancel: isCancelled }, partial);
    fs.renameSync(partial, input.outPath);
    const size = fs.statSync(input.outPath).size;
    const sha256 = await new Promise<string>((resolve, reject) => {
      const h = crypto.createHash('sha256');
      fs.createReadStream(input.outPath).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
    });
    report.output = { size, sha256 };
    d.info('packaged', { bytes: size, sha256, path: path.basename(input.outPath) });
    report.outcome.packaged = true;
    mark('package');
    ev.stage('completed', 1, 'Signed, verified and packaged');
    return report;
  } catch (e) {
    fs.rmSync(`${input.outPath}.part`, { force: true });
    if (e instanceof CancelledError) {
      d.warn('pipeline cancelled', { totalMs: Date.now() - t0 });
      throw e;
    }
    if (e instanceof PipelineError) throw e;
    // The original error (with its stack) is logged here; the job only keeps the message.
    d.error('unexpected error inside the pipeline', { totalMs: Date.now() - t0, signed: report.outcome.signed, err: errInfo(e) });
    throw new PipelineError((e as Error).message, report, { cause: e });
  } finally {
    fs.rmSync(input.tempDir, { recursive: true, force: true });
  }
}
