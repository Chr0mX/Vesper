import forge from 'node-forge';
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Test-only PKI: a fake root, a WWDR-like intermediate and an "Apple Development" leaf. Never Apple-trusted. */
export interface TestPki {
  root: forge.pki.Certificate;
  inter: forge.pki.Certificate;
  leaf: forge.pki.Certificate;
  leafKey: forge.pki.rsa.PrivateKey;
  interKey: forge.pki.rsa.PrivateKey;
  rootKey: forge.pki.rsa.PrivateKey;
  teamId: string;
}

function cert(subject: forge.pki.CertificateField[], issuer: forge.pki.CertificateField[], pub: forge.pki.PublicKey, signKey: forge.pki.PrivateKey, serial: string, exts: object[], days = 365) {
  const c = forge.pki.createCertificate();
  c.publicKey = pub;
  c.serialNumber = serial;
  c.validity.notBefore = new Date(Date.now() - 86400_000);
  c.validity.notAfter = new Date(Date.now() + days * 86400_000);
  c.setSubject(subject);
  c.setIssuer(issuer);
  c.setExtensions(exts);
  c.sign(signKey as forge.pki.rsa.PrivateKey, forge.md.sha256.create());
  return c;
}

let cached: TestPki | null = null;
export function testPki(): TestPki {
  if (cached) return cached;
  const teamId = 'TEAMID1234';
  const rk = forge.pki.rsa.generateKeyPair(2048);
  const ik = forge.pki.rsa.generateKeyPair(2048);
  const lk = forge.pki.rsa.generateKeyPair(2048);
  const rootName = [{ name: 'commonName', value: 'Vesper Test Root CA' }, { name: 'organizationName', value: 'Vesper Test' }];
  const interName = [{ name: 'commonName', value: 'Vesper Test WWDR CA' }, { shortName: 'OU', value: 'G3' }, { name: 'organizationName', value: 'Vesper Test' }];
  const leafName = [
    { type: '0.9.2342.19200300.100.1.1', value: 'TESTUID' },
    { name: 'commonName', value: `Apple Development: Test User (${teamId})` },
    { shortName: 'OU', value: teamId },
    { name: 'organizationName', value: 'Test User' },
    { name: 'countryName', value: 'US' },
  ];
  const root = cert(rootName, rootName, rk.publicKey, rk.privateKey, '01', [{ name: 'basicConstraints', cA: true, critical: true }, { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true }], 3650);
  const inter = cert(interName, rootName, ik.publicKey, rk.privateKey, '02', [
    { name: 'basicConstraints', cA: true, critical: true },
    { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true },
    { id: '1.2.840.113635.100.6.2.1', value: forge.asn1.toDer(forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.NULL, false, '')).getBytes() },
  ], 1825);
  const leaf = cert(leafName, interName, lk.publicKey, ik.privateKey, '7a1b2c3d4e5f', [
    { name: 'basicConstraints', cA: false, critical: true },
    { name: 'keyUsage', digitalSignature: true, critical: true },
    { name: 'extKeyUsage', codeSigning: true, critical: true },
  ]);
  cached = { root, inter, leaf, leafKey: lk.privateKey, interKey: ik.privateKey, rootKey: rk.privateKey, teamId };
  return cached;
}

export const derOf = (c: forge.pki.Certificate) => Buffer.from(forge.asn1.toDer(forge.pki.certificateToAsn1(c)).getBytes(), 'binary');

export function makeP12(pki: TestPki, password: string, withChain = true): Buffer {
  const chain = withChain ? [pki.leaf, pki.inter, pki.root] : [pki.leaf];
  const asn = forge.pkcs12.toPkcs12Asn1(pki.leafKey, chain, password, { algorithm: '3des', friendlyName: 'Test User' });
  return Buffer.from(forge.asn1.toDer(asn).getBytes(), 'binary');
}

export interface ProfileOptions {
  name?: string;
  appId: string; // e.g. "TEAMID1234.*" or "TEAMID1234.com.example.app"
  devices?: string[];
  getTaskAllow?: boolean;
  allDevices?: boolean;
  extraEntitlements?: string; // raw plist key/values
  expires?: Date;
}

export function makeProfile(pki: TestPki, o: ProfileOptions): Buffer {
  const iso = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
  const leafB64 = derOf(pki.leaf).toString('base64');
  const devices = o.devices ?? ['00008030-001A2B3C4D5E6F70'];
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>AppIDName</key>
	<string>Test App ID</string>
	<key>ApplicationIdentifierPrefix</key>
	<array><string>${pki.teamId}</string></array>
	<key>CreationDate</key>
	<date>${iso(new Date(Date.now() - 86400_000))}</date>
	<key>DeveloperCertificates</key>
	<array><data>${leafB64}</data></array>
	<key>Entitlements</key>
	<dict>
		<key>application-identifier</key>
		<string>${o.appId}</string>
		<key>com.apple.developer.team-identifier</key>
		<string>${pki.teamId}</string>
		<key>get-task-allow</key>
		${o.getTaskAllow === false ? '<false/>' : '<true/>'}
		<key>keychain-access-groups</key>
		<array><string>${pki.teamId}.*</string></array>
		${o.extraEntitlements ?? ''}
	</dict>
	<key>ExpirationDate</key>
	<date>${iso(o.expires ?? new Date(Date.now() + 7 * 86400_000))}</date>
	<key>Name</key>
	<string>${o.name ?? 'Vesper Test Profile'}</string>
	${o.allDevices ? '<key>ProvisionsAllDevices</key><true/>' : `<key>ProvisionedDevices</key><array>${devices.map((d) => `<string>${d}</string>`).join('')}</array>`}
	<key>TeamIdentifier</key>
	<array><string>${pki.teamId}</string></array>
	<key>TeamName</key>
	<string>Test User</string>
	<key>TimeToLive</key>
	<integer>7</integer>
	<key>UUID</key>
	<string>11111111-2222-3333-4444-555555555555</string>
	<key>Version</key>
	<integer>1</integer>
</dict>
</plist>
`;
  const p7 = forge.pkcs7.createSignedData();
  p7.content = forge.util.createBuffer(xml, 'utf8');
  p7.addCertificate(pki.leaf);
  p7.addSigner({ key: pki.leafKey, certificate: pki.leaf, digestAlgorithm: forge.pki.oids.sha256, authenticatedAttributes: [{ type: forge.pki.oids.contentType, value: forge.pki.oids.data }, { type: forge.pki.oids.messageDigest }, { type: forge.pki.oids.signingTime, value: new Date() as unknown as string }] });
  p7.sign();
  return Buffer.from(forge.asn1.toDer(p7.toAsn1()).getBytes(), 'binary');
}

const here = path.dirname(fileURLToPath(import.meta.url));
export function fixtureMachO(name: 'TestApp' | 'TestAppAdhoc' | 'Helper' | 'TestTweak' | 'TestTweakFat'): Buffer {
  return zlib.gunzipSync(fs.readFileSync(path.join(here, '..', 'fixtures', 'macho', `${name}.bin.gz`)));
}

export function infoPlist(o: { id: string; exe: string; packageType?: string; name?: string; minOs?: string; extra?: string }): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleDisplayName</key>
	<string>${o.name ?? 'Test App'}</string>
	<key>CFBundleExecutable</key>
	<string>${o.exe}</string>
	<key>CFBundleIdentifier</key>
	<string>${o.id}</string>
	<key>CFBundleName</key>
	<string>${o.name ?? 'Test App'}</string>
	<key>CFBundlePackageType</key>
	<string>${o.packageType ?? 'APPL'}</string>
	<key>CFBundleShortVersionString</key>
	<string>1.2.3</string>
	<key>CFBundleVersion</key>
	<string>45</string>
	<key>MinimumOSVersion</key>
	<string>${o.minOs ?? '14.0'}</string>
	${o.extra ?? ''}
</dict>
</plist>
`;
}

/** Builds Payload/Test.app with a framework, an app extension, a loose dylib and localized resources. */
export function buildTestApp(dir: string, o: { bundleId?: string; minOs?: string } = {}): string {
  const id = o.bundleId ?? 'com.example.vesper.test';
  const app = path.join(dir, 'Payload', 'Test.app');
  const w = (rel: string, data: Buffer | string, mode = 0o644) => {
    const f = path.join(app, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, data, { mode });
  };
  w('Info.plist', infoPlist({ id, exe: 'TestApp', minOs: o.minOs }));
  w('TestApp', fixtureMachO('TestApp'), 0o755);
  w('PkgInfo', 'APPL????');
  w('en.lproj/Localizable.strings', '"hello" = "Hello";\n');
  w('Base.lproj/Main.storyboardc/Info.plist', infoPlist({ id: 'storyboard', exe: 'none' }));
  w('Assets.car', Buffer.alloc(1024, 7));
  w('Frameworks/Helper.framework/Info.plist', infoPlist({ id: `${id}.Helper`, exe: 'Helper', packageType: 'FMWK' }));
  w('Frameworks/Helper.framework/Helper', fixtureMachO('Helper'), 0o755);
  w('Frameworks/libTestTweak.dylib', fixtureMachO('TestTweakFat'), 0o755);
  w('PlugIns/Share.appex/Info.plist', infoPlist({ id: `${id}.share`, exe: 'Share', packageType: 'XPC!' }));
  w('PlugIns/Share.appex/Share', fixtureMachO('TestAppAdhoc'), 0o755);
  w('PlugIns/Share.appex/en.lproj/InfoPlist.strings', '"x" = "y";\n');
  return app;
}

/** A minimal Debian package: ar archive with gzip-compressed ustar control and data tarballs. */
export function makeDeb(control: string, files: { path: string; data: Buffer; mode?: number }[]): Buffer {
  const tar = (entries: { path: string; data: Buffer | null; mode: number }[]) => {
    const blocks: Buffer[] = [];
    for (const e of entries) {
      const h = Buffer.alloc(512);
      h.write(e.path, 0, 100, 'latin1');
      h.write(`${e.mode.toString(8).padStart(7, '0')}\0`, 100, 'latin1');
      h.write('0000000\0', 108, 'latin1');
      h.write('0000000\0', 116, 'latin1');
      h.write(`${(e.data?.length ?? 0).toString(8).padStart(11, '0')}\0`, 124, 'latin1');
      h.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 'latin1');
      h.write(e.data ? '0' : '5', 156, 'latin1');
      h.write('ustar\0', 257, 'latin1');
      h.write('00', 263, 'latin1');
      h.fill(0x20, 148, 156);
      let sum = 0;
      for (const b of h) sum += b;
      h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
      blocks.push(h);
      if (e.data) blocks.push(e.data, Buffer.alloc((512 - (e.data.length % 512)) % 512));
    }
    blocks.push(Buffer.alloc(1024));
    return zlib.gzipSync(Buffer.concat(blocks));
  };
  const dirs = new Set<string>();
  for (const f of files) {
    const parts = f.path.split('/').slice(0, -1);
    for (let i = 1; i <= parts.length; i++) dirs.add(`./${parts.slice(0, i).join('/')}/`);
  }
  const data = tar([...[...dirs].sort().map((d) => ({ path: d, data: null, mode: 0o755 })), ...files.map((f) => ({ path: `./${f.path}`, data: f.data, mode: f.mode ?? 0o644 }))]);
  const ctl = tar([{ path: './control', data: Buffer.from(control), mode: 0o644 }]);
  const member = (name: string, body: Buffer) => {
    const h = Buffer.alloc(60, 0x20);
    h.write(name, 0, 'latin1');
    h.write('0', 16, 'latin1');
    h.write('0', 28, 'latin1');
    h.write('0', 34, 'latin1');
    h.write('100644', 40, 'latin1');
    h.write(String(body.length), 48, 'latin1');
    h.write('`\n', 58, 'latin1');
    return Buffer.concat([h, body, body.length % 2 ? Buffer.from('\n') : Buffer.alloc(0)]);
  };
  return Buffer.concat([Buffer.from('!<arch>\n'), member('debian-binary', Buffer.from('2.0\n')), member('control.tar.gz', ctl), member('data.tar.gz', data)]);
}
