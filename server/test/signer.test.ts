import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { buildTestApp, derOf, fixtureMachO, makeP12, makeProfile, testPki } from './helpers/pki.js';
import { parseP12, buildChain } from '../src/signing/identity.js';
import { parseProfile } from '../src/signing/profile.js';
import { signBundle, signMachO, type SignerKey } from '../src/signing/signer.js';
import { verifyBundle, verifyMachO } from '../src/signing/verify.js';
import { ArchO, parseSlices, readMachOLayout } from '../src/signing/macho.js';
import { parseSuperBlob, CSSLOT_REQUIREMENTS, CSSLOT_DER_ENTITLEMENTS } from '../src/signing/codesign.js';
import { parsePlistDict, isDict } from '../src/util/plist.js';

function signerKey(): SignerKey {
  const pki = testPki();
  const id = parseP12(makeP12(pki, 'pw123'), 'pw123');
  const chain = buildChain(id);
  return { certDer: id.certDer, privateKey: id.privateKey!, chainDer: chain.chain, subjectCN: id.info.commonName, teamId: id.info.teamId! };
}

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'vesper-test-'));
}

function sigOf(file: Buffer, slice = 0) {
  const s = readMachOLayout(file).slices[slice];
  const a = new ArchO(file.subarray(s.offset, s.offset + s.size));
  return { a, sig: parseSuperBlob(a.buf.subarray(a.codeSignature!.dataoff, a.codeSignature!.dataoff + a.codeSignature!.datasize)) };
}

test('p12 parsing: chain from the p12 is verified by signature', () => {
  const pki = testPki();
  const id = parseP12(makeP12(pki, 'secret'), 'secret');
  assert.equal(id.info.teamId, pki.teamId);
  assert.equal(id.info.certType, 'Apple Development');
  const chain = buildChain(id);
  assert.equal(chain.complete, true);
  assert.equal(chain.chain.length, 2);
  assert.throws(() => parseP12(makeP12(pki, 'secret'), 'wrong'), /password is incorrect/);
});

test('profile parsing', () => {
  const p = parseProfile(makeProfile(testPki(), { appId: 'TEAMID1234.*' }));
  assert.equal(p.teamId, 'TEAMID1234');
  assert.equal(p.bundlePattern, '*');
  assert.equal(p.type, 'development');
  assert.equal(p.certificateSha1s[0], crypto.createHash('sha1').update(derOf(testPki().leaf)).digest('hex').toUpperCase());
});

test('signMachO adds a signature to an unsigned executable and it verifies', () => {
  const key = signerKey();
  const out = signMachO(fixtureMachO('TestApp'), { key, identifier: 'com.example.x', infoPlist: null, codeResources: null, entitlementsXml: null, hashMode: 'sha256' });
  const r = verifyMachO(out, { identifier: 'com.example.x' });
  assert.deepEqual(r.errors, []);
  assert.equal(r.slices[0].teamId, 'TEAMID1234');
});

test('signMachO replaces an existing ad-hoc signature and signs both slices of a fat binary', () => {
  const key = signerKey();
  const adhoc = signMachO(fixtureMachO('TestAppAdhoc'), { key, identifier: 'a', infoPlist: null, codeResources: null, entitlementsXml: null, hashMode: 'dual' });
  assert.deepEqual(verifyMachO(adhoc).errors, []);
  assert.equal(sigOf(adhoc).sig.codeDirectories.length, 2);
  const fat = signMachO(fixtureMachO('TestTweakFat'), { key, identifier: 'b', infoPlist: null, codeResources: null, entitlementsXml: null, hashMode: 'sha256' });
  const r = verifyMachO(fat);
  assert.deepEqual(r.errors, []);
  assert.equal(r.slices.length, 2);
  assert.equal(parseSlices(fat).length, 2);
});

test('tampering is detected', () => {
  const key = signerKey();
  const out = signMachO(fixtureMachO('TestApp'), { key, identifier: 'x', infoPlist: null, codeResources: null, entitlementsXml: null, hashMode: 'sha256' });
  out[0x4000 + 10] ^= 0xff;
  assert.match(verifyMachO(out).errors.join('\n'), /code page hash/);
});

test('signBundle signs nested code and the bundle verifies; tampering a resource breaks the seal', () => {
  const dir = tmp();
  try {
    const app = buildTestApp(dir);
    const profile = parseProfile(makeProfile(testPki(), { appId: 'TEAMID1234.*' }));
    const report = signBundle(app, { key: signerKey(), profiles: [profile] });
    assert.equal(report.bundles.length, 3);
    assert.ok(report.signedBinaries.includes('Frameworks/libTestTweak.dylib'));
    const v = verifyBundle(app);
    assert.deepEqual(v.errors, []);
    const ent = verifyMachO(fs.readFileSync(path.join(app, 'TestApp'))).slices[0].entitlementsXml!;
    assert.match(ent, /TEAMID1234\.com\.example\.vesper\.test/);
    fs.appendFileSync(path.join(app, 'en.lproj', 'Localizable.strings'), 'x');
    assert.match(verifyBundle(app).errors.join('\n'), /modified after signing/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CMS signature verifies with openssl', { skip: spawnSync('openssl', ['version']).status !== 0 }, () => {
  const dir = tmp();
  try {
    const key = signerKey();
    const out = signMachO(fixtureMachO('TestApp'), { key, identifier: 'x', infoPlist: null, codeResources: null, entitlementsXml: null, hashMode: 'sha256' });
    const { sig } = sigOf(out);
    fs.writeFileSync(path.join(dir, 'cms.der'), sig.cms!);
    fs.writeFileSync(path.join(dir, 'cd.bin'), sig.codeDirectories[0].raw);
    const pki = testPki();
    fs.writeFileSync(path.join(dir, 'ca.pem'), forgePem(derOf(pki.root)));
    execFileSync('openssl', ['cms', '-verify', '-inform', 'DER', '-in', path.join(dir, 'cms.der'), '-content', path.join(dir, 'cd.bin'), '-binary', '-CAfile', path.join(dir, 'ca.pem'), '-purpose', 'any', '-out', path.join(dir, 'o')], { stdio: 'pipe' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function forgePem(der: Buffer) {
  return `-----BEGIN CERTIFICATE-----\n${der.toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----\n`;
}

// Compares against zsign when VESPER_ZSIGN points to a zsign binary (reference implementation).
const zsign = process.env.VESPER_ZSIGN;
test('output matches zsign structure', { skip: !zsign || !fs.existsSync(zsign) }, () => {
  const dir = tmp();
  try {
    const pki = testPki();
    fs.writeFileSync(path.join(dir, 'id.p12'), makeP12(pki, 'pw123'));
    const profRaw = makeProfile(pki, { appId: 'TEAMID1234.com.example.vesper.test', extraEntitlements: '<key>com.apple.security.application-groups</key><array><string>group.x</string></array><key>aps-environment</key><string>development</string>' });
    fs.writeFileSync(path.join(dir, 'p.mobileprovision'), profRaw);
    const mineDir = path.join(dir, 'mine');
    const theirsDir = path.join(dir, 'theirs');
    const mine = buildTestApp(mineDir);
    const theirs = buildTestApp(theirsDir);
    signBundle(mine, { key: signerKey(), profiles: [parseProfile(profRaw)] });
    execFileSync(zsign!, ['-k', path.join(dir, 'id.p12'), '-p', 'pw123', '-m', path.join(dir, 'p.mobileprovision'), theirs], { stdio: 'pipe' });

    const zv = verifyBundle(theirs);
    assert.deepEqual(zv.errors, [], 'our verifier accepts zsign output');

    for (const rel of ['TestApp', 'Frameworks/Helper.framework/Helper', 'PlugIns/Share.appex/Share', 'Frameworks/libTestTweak.dylib']) {
      const m = sigOf(fs.readFileSync(path.join(mine, rel)));
      const t = sigOf(fs.readFileSync(path.join(theirs, rel)));
      const mc = m.sig.codeDirectories[0];
      const tc = t.sig.codeDirectories[0];
      assert.equal(mc.identifier, tc.identifier, `${rel} identifier`);
      assert.equal(mc.teamId, tc.teamId, `${rel} team`);
      assert.equal(mc.version, tc.version, `${rel} CD version`);
      assert.equal(mc.flags, tc.flags, `${rel} CD flags`);
      assert.equal(mc.execSegFlags, tc.execSegFlags, `${rel} execSeg flags`);
      assert.equal(mc.nSpecialSlots, tc.nSpecialSlots, `${rel} special slots`);
      assert.equal(mc.codeLimit, tc.codeLimit, `${rel} code limit`);
      assert.ok(m.sig.blobs.get(CSSLOT_REQUIREMENTS)!.equals(t.sig.blobs.get(CSSLOT_REQUIREMENTS)!), `${rel} requirements`);
      assert.equal(m.sig.entitlementsXml, t.sig.entitlementsXml, `${rel} entitlements`);
      const md = m.sig.blobs.get(CSSLOT_DER_ENTITLEMENTS);
      const td = t.sig.blobs.get(CSSLOT_DER_ENTITLEMENTS);
      assert.equal(!!md, !!td, `${rel} DER entitlements presence`);
      if (md && td) assert.ok(md.equals(td), `${rel} DER entitlements bytes`);
      for (let i = 0; i < mc.nCodeSlots; i++) assert.ok(mc.codeHash(i).equals(tc.codeHash(i)), `${rel} page ${i}`);
    }
    for (const rel of ['', 'Frameworks/Helper.framework/', 'PlugIns/Share.appex/']) {
      const a = fs.readFileSync(path.join(mine, rel, '_CodeSignature/CodeResources'));
      const b = fs.readFileSync(path.join(theirs, rel, '_CodeSignature/CodeResources'));
      const pa = parsePlistDict(a);
      const pb = parsePlistDict(b);
      assert.deepEqual(Object.keys(pa.files as object).sort(), Object.keys(pb.files as object).sort(), `${rel} files keys`);
      assert.deepEqual(Object.keys(pa.files2 as object).sort(), Object.keys(pb.files2 as object).sort(), `${rel} files2 keys`);
      assert.ok(isDict(pa.rules2) && isDict(pb.rules2));
      // Seals of signed code differ (signing time); everything else must be byte-identical.
      const blank = (x: Buffer) => x.toString().replace(/<data>\n\s*[A-Za-z0-9+/=]+\n\s*<\/data>/g, '<data/>');
      assert.equal(blank(a), blank(b), `${rel} CodeResources layout`);
      for (const [k, v] of Object.entries(pa.files2 as object)) {
        if (/(_CodeSignature\/CodeResources|Helper|Share|\.dylib)$/.test(k)) continue;
        assert.deepEqual(v, (pb.files2 as Record<string, unknown>)[k], `${rel} seal of ${k}`);
      }
      assert.deepEqual(pa.rules, pb.rules);
      assert.deepEqual(pa.rules2, pb.rules2);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
