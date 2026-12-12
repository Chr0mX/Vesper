import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultConfig, resolvePaths } from '../src/config.js';
import { createContext } from '../src/bootstrap.js';
import { buildApp } from '../src/app.js';
import forge from 'node-forge';
import { extractDeviceAttributes } from '../src/routes/udid.js';
import { buildXmlPlist, parsePlistDict } from '../src/util/plist.js';

const UDID = '00008110-001A2B3C4D5E6F78';
/** Stands in for the signed message an iPhone sends: binary framing around the plain property list. */
const deviceAnswer = (attrs: Record<string, string>) =>
  Buffer.concat([Buffer.from([0x30, 0x82, 0x04, 0x00, 0x06, 0x09, 0x2a]), Buffer.from(buildXmlPlist(attrs), 'utf8'), crypto.randomBytes(64)]);

test('a device reports its UDID through a profile, once, for the user who asked', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vesper-udid-'));
  const cfg = resolvePaths(defaultConfig(dir));
  cfg.tls.mode = 'none';
  cfg.server.publicBaseUrl = 'https://vesper.test';
  const { ctx } = createContext(cfg);
  const app = await buildApp(ctx, { secure: false });
  t.after(async () => {
    await app.close();
    ctx.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const setup = await app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'admin', password: `${crypto.randomBytes(12).toString('base64url')}-Aa1` } });
  assert.equal(setup.statusCode, 200, setup.body);
  const cookie = String(([] as string[]).concat(setup.headers['set-cookie'] as string | string[])[0]).split(';')[0];
  const csrf = setup.json().csrfToken as string;
  const me = { cookie, 'x-vesper-csrf': csrf };

  assert.equal((await app.inject({ method: 'POST', url: '/api/udid' })).statusCode, 401);
  const start = await app.inject({ method: 'POST', url: '/api/udid', headers: me });
  assert.equal(start.statusCode, 200, start.body);
  const { token, profileUrl } = start.json();
  assert.equal(profileUrl, `https://vesper.test/udid/profile/${token}`);
  assert.equal((await app.inject({ method: 'GET', url: `/api/udid/${token}`, headers: me })).json().received, false);

  const profile = await app.inject({ method: 'GET', url: `/udid/profile/${token}` });
  assert.equal(profile.statusCode, 200);
  assert.equal(profile.headers['content-type'], 'application/x-apple-aspen-config');
  const p = parsePlistDict(profile.body) as any;
  assert.equal(p.PayloadType, 'Profile Service');
  assert.equal(p.PayloadContent.URL, `https://vesper.test/udid/receive/${token}`);
  assert.deepEqual(p.PayloadContent.DeviceAttributes, ['UDID', 'PRODUCT', 'VERSION', 'IMEI', 'ICCID', 'SERIAL']);
  assert.equal((await app.inject({ method: 'GET', url: '/udid/profile/not-a-token' })).statusCode, 404);

  const post = (body: Buffer, url = `/udid/receive/${token}`) => app.inject({ method: 'POST', url, payload: body, headers: { 'content-type': 'application/pkcs7-signature' } });
  assert.equal((await post(deviceAnswer({ UDID: 'nonsense' }))).statusCode, 400);
  assert.equal((await post(Buffer.from('no plist here'))).statusCode, 400);
  const ok = await post(deviceAnswer({ UDID, PRODUCT: 'iPhone15,2', VERSION: '18.1' }));
  assert.equal(ok.statusCode, 301);
  assert.equal(ok.headers.location, `https://vesper.test/udid/result/${token}`);
  assert.equal((await post(deviceAnswer({ UDID: '11111111-2222222222222222' }))).statusCode, 404, 'a token works once');

  const got = (await app.inject({ method: 'GET', url: `/api/udid/${token}`, headers: me })).json();
  assert.deepEqual(
    { received: got.received, udid: got.udid, product: got.product, modelName: got.modelName, version: got.version, imei: got.imei, iccid: got.iccid, serial: got.serial },
    { received: true, udid: UDID, product: 'iPhone15,2', modelName: 'iPhone 14 Pro', version: '18.1', imei: null, iccid: null, serial: null },
  );
  const page = await app.inject({ method: 'GET', url: `/udid/result/${token}` });
  assert.ok(page.body.includes(UDID));
  assert.ok(!(await app.inject({ method: 'GET', url: '/udid/result/' + 'a'.repeat(43) })).body.includes(UDID));
  assert.equal((await app.inject({ method: 'GET', url: `/api/udid/${token}` })).statusCode, 401);

  ctx.db.run('UPDATE udid_requests SET expires_at = 0');
  assert.equal((await app.inject({ method: 'GET', url: `/udid/profile/${token}` })).statusCode, 404);
});

test('extractDeviceAttributes accepts both UDID forms and rejects other text', () => {
  assert.equal(extractDeviceAttributes(deviceAnswer({ UDID: 'a'.repeat(40) })).udid, 'A'.repeat(40));
  const noExtras = extractDeviceAttributes(deviceAnswer({ UDID }));
  assert.deepEqual({ product: noExtras.product, imei: noExtras.imei, iccid: noExtras.iccid, serial: noExtras.serial }, { product: null, imei: null, iccid: null, serial: null });
  assert.throws(() => extractDeviceAttributes(deviceAnswer({ UDID: '<script>' })));
});

test('the profile is CMS-signed with the local CA, and verifies against it, in local-ca mode', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vesper-udid-'));
  const cfg = resolvePaths(defaultConfig(dir));
  cfg.tls.mode = 'local-ca';
  cfg.server.publicBaseUrl = 'https://vesper.test';
  const { ctx } = createContext(cfg);
  ctx.tls.load();
  const app = await buildApp(ctx, { secure: false });
  t.after(async () => {
    await app.close();
    ctx.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const setup = await app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'admin', password: `${crypto.randomBytes(12).toString('base64url')}-Aa1` } });
  const cookie = String(([] as string[]).concat(setup.headers['set-cookie'] as string | string[])[0]).split(';')[0];
  const me = { cookie, 'x-vesper-csrf': setup.json().csrfToken as string };
  const { token } = (await app.inject({ method: 'POST', url: '/api/udid', headers: me })).json();

  const profile = await app.inject({ method: 'GET', url: `/udid/profile/${token}` });
  assert.equal(profile.statusCode, 200);
  const der = Buffer.isBuffer(profile.rawPayload) ? profile.rawPayload : Buffer.from(profile.body, 'binary');
  // A plain plist starts with "<?xml"; a CMS SignedData message is DER (starts with an ASN.1 SEQUENCE tag, 0x30).
  assert.equal(der[0], 0x30);
  const asn1 = forge.asn1.fromDer(forge.util.createBuffer(der.toString('binary'), 'raw'));
  const p7 = forge.pkcs7.messageFromAsn1(asn1) as forge.pkcs7.PkcsSignedData;
  const ca = ctx.tls.caMaterial();
  assert.ok(ca);
  const caCert = forge.pki.certificateFromPem(ca!.certPem);
  assert.equal(forge.pki.certificateToPem(p7.certificates[0]), forge.pki.certificateToPem(caCert));
  const xml = Buffer.from(p7.rawCapture.content.value[0].value, 'binary').toString('utf8');
  assert.ok(xml.includes('Profile Service'));
});
