import fs from 'node:fs';
import path from 'node:path';
import { buildXmlPlist, isDict, parsePlistDict, type PlistDict, type PlistValue } from '../util/plist.js';
import { findNestedBundles } from '../signing/signer.js';
import { pngSize } from './png.js';

export interface CustomizeOptions {
  displayName?: string;
  bundleId?: string;
  /** Rewrite nested bundle IDs that start with the old main ID (recommended when changing the ID). */
  updateNestedIds?: boolean;
  version?: string;
  build?: string;
  removeUrlSchemes?: boolean;
  fileSharing?: boolean;
  removeSupportedDevices?: boolean;
  removeWatchApps?: boolean;
  /** Paths (relative to the app) of extensions to remove. */
  removeExtensions?: string[];
  /** Must be true for any removal; the UI asks for confirmation first. */
  confirmRemovals?: boolean;
  iconPng?: Buffer;
  plistSet?: Record<string, string | number | boolean>;
  plistDelete?: string[];
}

export interface CustomizeReport {
  changes: string[];
  warnings: string[];
  newBundleId: string;
}

const PROTECTED_KEYS = new Set(['CFBundleExecutable', 'CFBundleIdentifier', 'CFBundlePackageType', 'CFBundleSupportedPlatforms', 'DTPlatformName', 'MinimumOSVersion', 'NSExtension', 'WKApplication', 'WKWatchKitApp']);
const BUNDLE_ID_RE = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
const VERSION_RE = /^\d+(\.\d+){0,2}$/;

function readPlist(file: string): PlistDict {
  return parsePlistDict(fs.readFileSync(file));
}

function writePlist(file: string, v: PlistDict) {
  fs.writeFileSync(file, buildXmlPlist(v as PlistValue));
}

export function validateCustomization(o: CustomizeOptions): string[] {
  const problems: string[] = [];
  if (o.bundleId !== undefined && !BUNDLE_ID_RE.test(o.bundleId)) problems.push('The bundle identifier may contain only letters, digits, hyphens and dots, with at least two parts');
  if (o.displayName !== undefined && (!o.displayName.trim() || o.displayName.length > 64)) problems.push('The display name must be 1–64 characters');
  if (o.version !== undefined && !VERSION_RE.test(o.version)) problems.push('The version must look like 1, 1.2 or 1.2.3');
  if (o.build !== undefined && !/^[0-9][0-9.]{0,30}$/.test(o.build)) problems.push('The build number must be numeric (dots allowed)');
  if ((o.removeWatchApps || o.removeExtensions?.length) && !o.confirmRemovals) problems.push('Removing extensions or Watch apps needs explicit confirmation');
  for (const k of Object.keys(o.plistSet ?? {})) if (PROTECTED_KEYS.has(k)) problems.push(`${k} cannot be changed with plist edits`);
  for (const k of o.plistDelete ?? []) if (PROTECTED_KEYS.has(k)) problems.push(`${k} cannot be deleted`);
  if (o.iconPng) {
    const s = pngSize(o.iconPng);
    if (!s) problems.push('The icon must be a PNG image');
    else if (s.width !== s.height || s.width < 120) problems.push('The icon must be square and at least 120×120 pixels (1024×1024 recommended)');
  }
  return problems;
}

/** Applies customizations to an extracted app before injection and signing. */
export function customizeApp(appDir: string, o: CustomizeOptions): CustomizeReport {
  const problems = validateCustomization(o);
  if (problems.length) throw new Error(problems.join('; '));
  const changes: string[] = [];
  const warnings: string[] = [];
  const infoPath = path.join(appDir, 'Info.plist');
  const info = readPlist(infoPath);
  const oldId = String(info.CFBundleIdentifier ?? '');
  let newId = oldId;

  // Removals first, so later ID rewrites do not touch removed bundles.
  const { bundles } = findNestedBundles(appDir);
  if (o.removeWatchApps) {
    for (const dir of ['Watch', 'com.apple.WatchPlaceholder']) {
      const p = path.join(appDir, dir);
      if (fs.existsSync(p)) {
        fs.rmSync(p, { recursive: true, force: true });
        changes.push(`Removed ${dir}/ (Watch app)`);
      }
    }
  }
  for (const rel of o.removeExtensions ?? []) {
    const b = bundles.find((x) => x.rel === rel && x.rel.endsWith('.appex'));
    if (!b) {
      warnings.push(`Extension ${rel} not found; nothing removed`);
      continue;
    }
    fs.rmSync(b.dir, { recursive: true, force: true });
    changes.push(`Removed extension ${rel} (${b.bundleId})`);
  }

  if (o.bundleId && o.bundleId !== oldId) {
    newId = o.bundleId;
    info.CFBundleIdentifier = newId;
    changes.push(`Bundle identifier ${oldId} → ${newId}`);
    warnings.push('Changing the bundle identifier gives the app a separate data container, and features tied to the original ID (iCloud, push, app groups, keychain sharing) need matching entitlements in the profile');
    if (o.updateNestedIds !== false) {
      for (const b of findNestedBundles(appDir).bundles) {
        const p = path.join(b.dir, 'Info.plist');
        const d = readPlist(p);
        const id = String(d.CFBundleIdentifier ?? '');
        let changed = false;
        if (id.startsWith(`${oldId}.`) || id === oldId) {
          d.CFBundleIdentifier = newId + id.slice(oldId.length);
          changes.push(`${b.rel}: ${id} → ${d.CFBundleIdentifier}`);
          changed = true;
        } else if (!b.rel.endsWith('.framework')) {
          warnings.push(`${b.rel} has bundle ID ${id}, which does not start with ${oldId}; it was not changed`);
        }
        // WatchKit and extension plists may reference the companion app ID.
        if (d.WKCompanionAppBundleIdentifier === oldId) {
          d.WKCompanionAppBundleIdentifier = newId;
          changed = true;
        }
        if (isDict(d.NSExtension) && isDict(d.NSExtension.NSExtensionAttributes) && d.NSExtension.NSExtensionAttributes.WKAppBundleIdentifier) {
          const w = String(d.NSExtension.NSExtensionAttributes.WKAppBundleIdentifier);
          if (w.startsWith(oldId)) {
            d.NSExtension.NSExtensionAttributes.WKAppBundleIdentifier = newId + w.slice(oldId.length);
            changed = true;
          }
        }
        if (changed) writePlist(p, d);
      }
    }
  }
  if (o.displayName) {
    info.CFBundleDisplayName = o.displayName;
    changes.push(`Display name → ${o.displayName}`);
    // Localized InfoPlist.strings override CFBundleDisplayName; report them instead of editing.
    const localized = fs.readdirSync(appDir).filter((d) => d.endsWith('.lproj') && fs.existsSync(path.join(appDir, d, 'InfoPlist.strings')));
    if (localized.length) warnings.push(`Localized names in ${localized.join(', ')} may still override the display name on devices using those languages`);
  }
  if (o.version) {
    info.CFBundleShortVersionString = o.version;
    changes.push(`Version → ${o.version}`);
  }
  if (o.build) {
    info.CFBundleVersion = o.build;
    changes.push(`Build → ${o.build}`);
  }
  if (o.removeUrlSchemes && info.CFBundleURLTypes) {
    delete info.CFBundleURLTypes;
    changes.push('Removed URL schemes');
    warnings.push('Without its URL schemes the app cannot be opened by links, and sign-in flows that return through a URL scheme may fail');
  }
  if (o.fileSharing !== undefined) {
    info.UIFileSharingEnabled = o.fileSharing;
    info.LSSupportsOpeningDocumentsInPlace = o.fileSharing;
    changes.push(`File sharing ${o.fileSharing ? 'enabled' : 'disabled'}`);
  }
  if (o.removeSupportedDevices && info.UISupportedDevices) {
    delete info.UISupportedDevices;
    changes.push('Removed UISupportedDevices restriction');
  }
  for (const [k, v] of Object.entries(o.plistSet ?? {})) {
    info[k] = v;
    changes.push(`Info.plist ${k} = ${JSON.stringify(v)}`);
  }
  for (const k of o.plistDelete ?? []) {
    if (k in info) {
      delete info[k];
      changes.push(`Info.plist ${k} removed`);
    }
  }
  if (o.iconPng) {
    for (const name of ['VesperIcon60x60@2x.png', 'VesperIcon60x60@3x.png', 'VesperIcon76x76@2x~ipad.png', 'VesperIcon83.5x83.5@2x~ipad.png']) {
      fs.writeFileSync(path.join(appDir, name), o.iconPng);
    }
    info.CFBundleIcons = { CFBundlePrimaryIcon: { CFBundleIconFiles: ['VesperIcon60x60'] } };
    info['CFBundleIcons~ipad'] = { CFBundlePrimaryIcon: { CFBundleIconFiles: ['VesperIcon60x60', 'VesperIcon76x76', 'VesperIcon83.5x83.5'] } };
    changes.push('Replaced the app icon');
    warnings.push('The home screen may keep showing a cached icon until the old app is deleted');
  }
  writePlist(infoPath, info);
  return { changes, warnings, newBundleId: newId };
}
