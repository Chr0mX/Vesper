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
  constructor(message: string, readonly report: JobReport) {
    super(message);
  }
}

function emptyReport(): JobReport {
  return { app: null, outcome: { packaged: false, signed: false, verified: false, deviceTested: false }, customize: null, injection: null, signing: null, verification: null, output: null, warnings: [], timings: {} };
}

/** The signing pipeline for one job. Runs inside a worker thread; everything here is synchronous or awaited in order. */
export async function runPipeline(input: PipelineInput, ev: PipelineEvents, isCancelled: () => boolean): Promise<JobReport> {
  const report = emptyReport();
  const o = input.options;
  let t = Date.now();
  const mark = (name: string) => {
    report.timings[name] = Date.now() - t;
    t = Date.now();
  };
  const checkCancel = () => {
    if (isCancelled()) throw new CancelledError();
  };
  const fail = (msg: string): never => {
    throw new PipelineError(msg, report);
  };
  const warn = (w: string) => {
    report.warnings.push(w);
    ev.log('warn', w);
  };

  try {
    ev.stage('preparing', 0.02, 'Preparing an isolated working folder');
    fs.rmSync(input.tempDir, { recursive: true, force: true });
    const extractRoot = path.join(input.tempDir, 'ipa');
    fs.mkdirSync(extractRoot, { recursive: true });
    const profiles: ProvisioningProfile[] = input.profiles.map((b) => parseProfile(Buffer.from(b, 'base64')));
    if (!profiles.length) fail('No provisioning profile selected');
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
    mark('inspect');
    checkCancel();

    // ---------------------------------------------------------- customize
    if (o.customize && Object.keys(o.customize).length) {
      ev.stage('customizing', 0.15, 'Applying customizations');
      const { iconPath, ...rest } = o.customize;
      const c: CustomizeOptions = { ...rest };
      if (iconPath) c.iconPng = fs.readFileSync(iconPath);
      report.customize = customizeApp(appDir, c);
      for (const w of report.customize.warnings) warn(w);
      for (const ch of report.customize.changes) ev.log('info', ch);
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
      const info = parsePlistDict(fs.readFileSync(path.join(appDir, 'Info.plist')));
      report.injection = injectTweaks(appDir, String(info.CFBundleExecutable), items, { weak: o.injectWeak ?? false, runtime, minOs: String(info.MinimumOSVersion ?? '14.0') });
      for (const w of report.injection.warnings) warn(w);
      ev.log('info', `Injected: ${report.injection.injected.join(', ')}`);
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
    else if (!main.provisionsAllDevices && main.type !== 'app-store') warn(`Profile "${main.name}" lists ${main.devices.length} device${main.devices.length === 1 ? '' : 's'}; the iPhone's UDID must be one of them or the install fails`);
    if (main.type === 'app-store') warn('This is an App Store distribution profile; apps signed with it cannot be installed directly on devices');
    const originalEnt = inspection.mainSignature.entitlements;
    if (originalEnt && typeof originalEnt === 'object') {
      const missing = Object.keys(originalEnt as object).filter((k) => !(k in main.entitlements) && !['get-task-allow', 'application-identifier', 'com.apple.developer.team-identifier', 'keychain-access-groups'].includes(k));
      if (missing.length) warn(`The app was built with entitlements the profile does not grant; related features may not work: ${missing.join(', ')}`);
    }
    if (isDict(info) && info.UISupportedDevices) warn('Info.plist restricts the app to specific device models (UISupportedDevices)');
    mark('validate');
    checkCancel();

    if (o.dropUncoveredExtensions) {
      for (const b of findNestedBundles(appDir).bundles) {
        if (!b.rel.endsWith('.appex')) continue;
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
    for (const b of report.signing.bundles) for (const c of b.entitlementChanges) ev.log('info', `${b.path}: ${c}`);
    report.outcome.signed = true;
    mark('sign');
    checkCancel();

    // ---------------------------------------------------------- verify
    ev.stage('verifying', 0.78, 'Verifying every signature');
    report.verification = verifyBundle(appDir);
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
    report.outcome.packaged = true;
    mark('package');
    ev.stage('completed', 1, 'Signed, verified and packaged');
    return report;
  } catch (e) {
    fs.rmSync(`${input.outPath}.part`, { force: true });
    if (e instanceof CancelledError || e instanceof PipelineError) throw e;
    throw new PipelineError((e as Error).message, report);
  } finally {
    fs.rmSync(input.tempDir, { recursive: true, force: true });
  }
}
