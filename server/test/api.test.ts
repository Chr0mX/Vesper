import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { defaultConfig, resolvePaths } from '../src/config.js';
import { createContext } from '../src/bootstrap.js';
import { buildApp } from '../src/app.js';
import { createZip, extractZip, listZip } from '../src/archive/zip.js';
import { parseSlices } from '../src/signing/macho.js';
import { buildTestApp, fixtureMachO, makeDeb, makeP12, makeProfile, testPki } from './helpers/pki.js';
import type { AppContext } from '../src/context.js';
import { parsePlistDict } from '../src/util/plist.js';

/** Drives the HTTP API like the PWA does: setup, sign-in, chunked uploads, a signing job, download and install links. */

class Client {
  cookie = '';
  csrf = '';
  constructor(private app: FastifyInstance) {}

  async call(method: string, url: string, payload?: unknown, headers: Record<string, string> = {}): Promise<LightMyRequestResponse> {
    const h: Record<string, string> = { ...headers };
    if (this.cookie) h.cookie = this.cookie;
    if (this.csrf && method !== 'GET') h['x-vesper-csrf'] = this.csrf;
    const res = await this.app.inject({ method: method as 'GET', url, payload: payload as string, headers: h });
    const set = res.headers['set-cookie'];
    if (set) {
      const first = (Array.isArray(set) ? set : [set]).find((c) => c.startsWith('vesper_sid='));
      if (first) this.cookie = first.split(';')[0];
    }
    return res;
  }

  async json<T = any>(method: string, url: string, payload?: unknown, expect = 200): Promise<T> {
    const res = await this.call(method, url, payload);
    assert.equal(res.statusCode, expect, `${method} ${url} -> ${res.statusCode} ${res.body}`);
    return res.json() as T;
  }

  async upload(kind: string, filename: string, data: Buffer, chunk = 7000): Promise<string> {
    const up = await this.json('POST', '/api/uploads', { kind, filename, size: data.length });
    let offset = 0;
    while (offset < data.length) {
      const part = data.subarray(offset, offset + chunk);
      const res = await this.call('PUT', `/api/uploads/${up.id}?offset=${offset}`, part, { 'content-type': 'application/octet-stream' });
      assert.equal(res.statusCode, 200, res.body);
      offset = res.json().received;
    }
    return up.id;
  }
}

async function waitForJob(c: Client, id: number, ms = 60000) {
  const end = Date.now() + ms;
  for (;;) {
    const j = await c.json('GET', `/api/jobs/${id}`);
    if (['completed', 'failed', 'cancelled'].includes(j.status)) return j;
    if (Date.now() > end) throw new Error(`job ${id} still ${j.status}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

test('full API flow', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vesper-api-'));
  const cfg = resolvePaths(defaultConfig(dir));
  cfg.tls.mode = 'none';
  cfg.server.publicBaseUrl = 'https://vesper.test';
  cfg.limits.chunkSizeMB = 1;
  const { ctx } = createContext(cfg);
  const app = await buildApp(ctx, { secure: false });
  ctx.jobs.start();
  t.after(async () => {
    await app.close();
    await ctx.jobs.stop();
    ctx.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const admin = new Client(app);
  const anon = new Client(app);

  await t.test('setup creates the first administrator once and shows the recovery key', async () => {
    assert.equal((await anon.json('GET', '/api/setup')).needsSetup, true);
    assert.equal((await anon.call('POST', '/api/setup', { username: 'admin', password: 'short' })).statusCode, 400);
    const r = await admin.json('POST', '/api/setup', { username: 'admin', password: 'correct-horse-battery' });
    admin.csrf = r.csrfToken;
    assert.match(r.recoveryKey, /^[A-Z0-9]{5}(-[A-Z0-9]{5})+$/);
    assert.ok(r.user.permissions.includes('admin.users'));
    assert.equal((await anon.call('POST', '/api/setup', { username: 'x', password: 'correct-horse-battery' })).statusCode, 409);
    assert.equal((await anon.json('GET', '/api/setup')).recoveryKeyPending, false);
  });

  await t.test('CSRF and authentication are enforced', async () => {
    assert.equal((await anon.call('GET', '/api/ipas')).statusCode, 401);
    const noCsrf = await app.inject({ method: 'POST', url: '/api/admin/users', headers: { cookie: admin.cookie }, payload: { username: 'x', roleId: 1 } });
    assert.equal(noCsrf.statusCode, 403);
  });

  await t.test('the port is changed from the API: the listener moves and the config file keeps the rest', async () => {
    assert.equal((await admin.call('PUT', '/api/admin/server/port', { port: 1739 })).statusCode, 409, 'no running listener');
    const configFile = path.join(dir, 'vesper.config.json');
    fs.writeFileSync(configFile, JSON.stringify({ server: { port: 1738, httpPort: 8080, httpsPort: 8443, trustProxy: true }, limits: { jobConcurrency: 3 } }));
    const moves: number[] = [];
    let current = 1738;
    ctx.server = {
      get port() {
        return current;
      },
      async move(p: number) {
        moves.push(p);
        current = p;
      },
      configFile,
    };
    try {
      assert.equal((await admin.call('PUT', '/api/admin/server/port', { port: 70000 })).statusCode, 400);
      assert.equal((await admin.json('GET', '/api/admin/settings')).listeningPort, 1738);
      const r = await admin.json('PUT', '/api/admin/server/port', { port: 17391 });
      assert.equal(r.port, 17391);
      assert.equal(r.previous, 1738);
      assert.equal(r.firewall, process.platform === 'win32' ? r.firewall : 'not-windows');
      assert.deepEqual(moves, [17391]);
      const saved = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      assert.deepEqual(saved.server, { port: 17391, trustProxy: true });
      assert.equal(saved.limits.jobConcurrency, 3);
      assert.equal((await admin.json('PUT', '/api/admin/server/port', { port: 17391 })).firewall, 'unchanged');
      const auditRows = await admin.json('GET', '/api/admin/audit?action=server.port');
      assert.ok(auditRows.some((a: { details: { to: number } }) => a.details?.to === 17391));
    } finally {
      ctx.server = null;
    }
  });

  const user = new Client(app);
  await t.test('admin creates a user who must change the temporary password', async () => {
    const roles = await admin.json('GET', '/api/admin/roles');
    const standard = roles.find((r: { name: string }) => r.name === 'Standard');
    const r = await admin.json('POST', '/api/admin/users', { username: 'alice', roleId: standard.id });
    assert.ok(r.temporaryPassword);
    const me = await user.json('POST', '/api/auth/login', { username: 'alice', password: r.temporaryPassword });
    user.csrf = me.csrfToken;
    assert.equal(me.user.mustChangePassword, true);
    assert.equal((await user.call('GET', '/api/ipas')).statusCode, 403);
    // The app reads these on every start, also when reloaded on the password-change screen.
    assert.equal((await user.call('GET', '/api/setup')).statusCode, 200);
    assert.equal((await user.call('GET', '/api/health')).statusCode, 200);
    await user.json('POST', '/api/auth/password', { currentPassword: r.temporaryPassword, newPassword: 'wonderland-pass-2026' });
    assert.equal((await user.call('GET', '/api/ipas')).statusCode, 200);
  });

  await t.test('wrong passwords are rejected and audited', async () => {
    const r = await anon.call('POST', '/api/auth/login', { username: 'alice', password: 'wrong-password-123' });
    assert.equal(r.statusCode, 401);
    const audit = await admin.json('GET', '/api/admin/audit?action=auth.login_failed');
    assert.ok(audit.length >= 1);
    assert.ok(!JSON.stringify(audit).includes('wrong-password-123'));
  });

  const pki = testPki();
  let certId = 0, profileId = 0, ipaId = 0, jobId = 0;

  await t.test('certificate and profile upload through resumable chunks', async () => {
    const p12 = makeP12(pki, 'p12-pass');
    const up = await user.upload('p12', 'dev.p12', p12, 1000);
    const bad = await user.call('POST', '/api/certificates', { uploadId: up, password: 'nope', name: 'Dev' });
    assert.equal(bad.statusCode, 400);
    const up2 = await user.upload('p12', 'dev.p12', p12, 1000);
    const c = await user.json('POST', '/api/certificates', { uploadId: up2, password: 'p12-pass', name: 'Dev' });
    certId = c.certificate.id;
    assert.equal(c.certificate.teamId, pki.teamId);
    const prof = makeProfile(pki, { appId: `${pki.teamId}.*` });
    const p = await user.json('POST', '/api/profiles', { uploadId: await user.upload('profile', 'dev.mobileprovision', prof) });
    profileId = p.profile.id;
    const check = await user.json('GET', `/api/credentials/check?certificateId=${certId}&profileIds=${profileId}&bundleId=com.example.vesper.test`);
    assert.deepEqual(check.problems, []);
  });

  await t.test('resuming an upload continues at the confirmed offset', async () => {
    const data = Buffer.alloc(5000, 7);
    const up = await user.json('POST', '/api/uploads', { kind: 'icon', filename: 'x.png', size: data.length });
    await user.call('PUT', `/api/uploads/${up.id}?offset=0`, data.subarray(0, 2000), { 'content-type': 'application/octet-stream' });
    const wrong = await user.call('PUT', `/api/uploads/${up.id}?offset=0`, data.subarray(0, 2000), { 'content-type': 'application/octet-stream' });
    assert.equal(wrong.statusCode, 409);
    assert.equal(wrong.json().details.received, 2000);
    assert.equal((await user.json('GET', `/api/uploads/${up.id}`)).received, 2000);
    await user.json('DELETE', `/api/uploads/${up.id}`);
  });

  await t.test('IPA upload is inspected', async () => {
    const work = fs.mkdtempSync(path.join(dir, 'ipa-'));
    buildTestApp(work);
    const ipaFile = path.join(dir, 'Test.ipa');
    await createZip({ root: path.join(work), prefix: '' }, ipaFile);
    const r = await user.json('POST', '/api/ipas', { uploadId: await user.upload('ipa', 'Test.ipa', fs.readFileSync(ipaFile), 64 * 1024) });
    ipaId = r.ipa.id;
    assert.equal(r.ipa.bundleId, 'com.example.vesper.test');
    assert.equal(r.ipa.encrypted, false);
    const dup = await user.call('POST', '/api/ipas', { uploadId: await user.upload('ipa', 'Test.ipa', fs.readFileSync(ipaFile), 64 * 1024) });
    assert.equal(dup.statusCode, 409);
  });

  await t.test('signing job runs in a worker and produces a verified IPA', async () => {
    const r = await user.json('POST', '/api/jobs', {
      ipaIds: [ipaId], certificateId: certId, profileIds: [profileId],
      options: { customize: { displayName: 'Vesper Test', version: '2.0' } },
    });
    jobId = r.jobIds[0];
    const j = await waitForJob(user, jobId);
    assert.equal(j.status, 'completed', JSON.stringify({ error: j.error, events: j.events }));
    assert.equal(j.report.outcome.verified, true);
    assert.equal(j.report.outcome.deviceTested, false);
    const dl = await user.call('GET', `/api/jobs/${jobId}/download`);
    assert.equal(dl.statusCode, 200);
    const out = path.join(dir, 'signed.ipa');
    fs.writeFileSync(out, dl.rawPayload);
    const names = (await listZip(out, 1000)).map((e) => e.name);
    assert.ok(names.includes('Payload/Test.app/_CodeSignature/CodeResources'));
    assert.ok(names.includes('Payload/Test.app/embedded.mobileprovision'));
    const ranged = await user.call('GET', `/api/jobs/${jobId}/download`, undefined, { range: 'bytes=0-3' });
    assert.equal(ranged.statusCode, 206);
    assert.equal(ranged.rawPayload.toString('latin1'), 'PK\x03\x04');
  });

  await t.test('a .dylib tweak is injected, loaded by the executable and signed', async () => {
    const up = await user.upload('dylib', 'libVesperTweak.dylib', fixtureMachO('TestTweak'), 64 * 1024);
    const tweak = await user.json('POST', '/api/tweaks', { uploadId: up });
    const r = await user.json('POST', '/api/jobs', { ipaIds: [ipaId], certificateId: certId, profileIds: [profileId], options: { tweakIds: [tweak.id] } });
    const j = await waitForJob(user, r.jobIds[0]);
    assert.equal(j.status, 'completed', JSON.stringify({ error: j.error, events: j.events }));
    assert.equal(j.report.outcome.verified, true);
    const out = path.join(dir, 'tweaked.ipa');
    fs.writeFileSync(out, (await user.call('GET', `/api/jobs/${j.id}/download`)).rawPayload);
    const names = (await listZip(out, 1000)).map((e) => e.name);
    assert.ok(names.includes('Payload/Test.app/Frameworks/libVesperTweak.dylib'), names.join('\n'));
    const x = fs.mkdtempSync(path.join(dir, 'tweaked-'));
    await extractZip(out, x, { maxEntries: 1000, maxTotalBytes: 64 * 1024 * 1024, filter: (n) => n === 'Payload/Test.app/TestApp' });
    for (const slice of parseSlices(fs.readFileSync(path.join(x, 'Payload/Test.app/TestApp')))) {
      assert.ok(slice.dylibs.some((d) => d.name.endsWith('/libVesperTweak.dylib')), `load commands: ${slice.dylibs.map((d) => d.name).join(', ')}`);
    }
  });

  await t.test('a .deb tweak is unpacked, its dylib injected and the app signed', async () => {
    const control = 'Package: com.example.vespertweak\nName: Vesper Deb Test\nVersion: 1.0\nArchitecture: iphoneos-arm\nDescription: test\n';
    const deb = makeDeb(control, [
      { path: 'Library/MobileSubstrate/DynamicLibraries/VesperDeb.dylib', data: fixtureMachO('TestTweak'), mode: 0o755 },
      { path: 'Library/MobileSubstrate/DynamicLibraries/VesperDeb.plist', data: Buffer.from('{ Filter = { Bundles = ( "com.example.vesper.test" ); }; }') },
    ]);
    const tweak = await user.json('POST', '/api/tweaks', { uploadId: await user.upload('deb', 'vesper-test.deb', deb, 64 * 1024) });
    assert.equal(tweak.kind, 'deb');
    const r = await user.json('POST', '/api/jobs', { ipaIds: [ipaId], certificateId: certId, profileIds: [profileId], options: { tweakIds: [tweak.id] } });
    const j = await waitForJob(user, r.jobIds[0]);
    assert.equal(j.status, 'completed', JSON.stringify({ error: j.error, events: j.events }));
    assert.equal(j.report.outcome.verified, true);
    const out = path.join(dir, 'deb-tweaked.ipa');
    fs.writeFileSync(out, (await user.call('GET', `/api/jobs/${j.id}/download`)).rawPayload);
    const x = fs.mkdtempSync(path.join(dir, 'deb-'));
    await extractZip(out, x, { maxEntries: 1000, maxTotalBytes: 64 * 1024 * 1024, filter: (n) => n === 'Payload/Test.app/TestApp' });
    for (const slice of parseSlices(fs.readFileSync(path.join(x, 'Payload/Test.app/TestApp')))) {
      assert.ok(slice.dylibs.some((d) => d.name.endsWith('/VesperDeb.dylib')), `load commands: ${slice.dylibs.map((d) => d.name).join(', ')}`);
    }
  });

  await t.test('install link serves a manifest without a session and expires', async () => {
    const r = await user.json('POST', `/api/jobs/${jobId}/install`);
    assert.match(r.itmsUrl, /^itms-services:\/\/\?action=download-manifest&url=https%3A%2F%2Fvesper\.test%2Finstall%2F/);
    const manifestPath = new URL(r.manifestUrl).pathname;
    const m = await anon.call('GET', manifestPath);
    assert.equal(m.statusCode, 200);
    const plist = parsePlistDict(m.body) as any;
    assert.equal(plist.items[0].metadata['bundle-identifier'], 'com.example.vesper.test');
    assert.match(plist.items[0].assets[0].url, /^https:\/\/vesper\.test\/install\/.+\/app\.ipa$/);
    const ipa = await anon.call('GET', manifestPath.replace('manifest.plist', 'app.ipa'));
    assert.equal(ipa.statusCode, 200);
    (ctx as AppContext).db.run('UPDATE install_tokens SET expires_at = 0');
    assert.equal((await anon.call('GET', manifestPath)).statusCode, 410);
    assert.equal((await anon.call('GET', '/install/not-a-token/manifest.plist')).statusCode, 404);
  });

  await t.test('users cannot see each other\'s data', async () => {
    assert.equal((await admin.call('GET', `/api/ipas/${ipaId}`)).statusCode, 403);
    assert.equal((await admin.call('GET', `/api/jobs/${jobId}/download`)).statusCode, 403);
    const all = await admin.json('GET', '/api/jobs?all=1');
    assert.equal(all.length, 3); // the plain signing job and the two tweak jobs
    assert.equal((await user.call('GET', '/api/jobs?all=1')).statusCode, 403);
  });

  await t.test('dashboard, notifications, storage, diagnostics and backup', async () => {
    const d = await user.json('GET', '/api/dashboard');
    assert.equal(d.ipas, 1);
    assert.equal(d.signed, 3);
    const n = await user.json('GET', '/api/notifications');
    assert.ok(n.items.some((x: { kind: string }) => x.kind.startsWith('job')));
    const s = await admin.json('GET', '/api/admin/storage');
    assert.ok(s.users.length === 2);
    const diag = await admin.json('GET', '/api/admin/diagnostics');
    assert.equal(diag.counts.users, 2);
    const b = await admin.json('POST', '/api/admin/backups', {});
    const list = await admin.json('GET', '/api/admin/backups');
    assert.equal(list.backups.length, 1);
    const v = await admin.json('POST', `/api/admin/backups/${list.backups[0].id}/verify`, {});
    assert.equal(v.ok, true, JSON.stringify(v));
    void b;
  });

  await t.test('settings validate input', async () => {
    assert.equal((await admin.call('PUT', '/api/admin/settings', { runtime: { installLinkMinutes: 0 } })).statusCode, 400);
    const r = await admin.json('PUT', '/api/admin/settings', { runtime: { installLinkMinutes: 30, anisette: { mode: 'remote' } } });
    assert.equal(r.runtime.installLinkMinutes, 30);
    assert.equal(r.runtime.anisette.mode, 'remote');
  });

  await t.test('anisette administration and isolation', async () => {
    const st = await admin.json('GET', '/api/admin/anisette');
    assert.equal(st.local.supported, false);
    assert.ok(st.servers.some((s: { url: string; enabled: boolean }) => s.url === 'https://ani.sidestore.io' && !s.enabled));
    assert.equal((await user.call('GET', '/api/admin/anisette')).statusCode, 403);
    const mine = await user.json('GET', '/api/apple/anisette');
    assert.equal(mine.identity.exists, false);
    // No server enabled: the Apple sign-in reports Anisette as unavailable instead of trying Apple.
    const login = await user.call('POST', '/api/apple/login', { appleId: 'someone@example.com', password: 'x' });
    assert.equal(login.statusCode, 503);
    assert.equal(login.json().code, 'anisette_unavailable');
  });

  await t.test('static shell and API 404s', async () => {
    const r = await anon.call('GET', '/api/does-not-exist');
    assert.equal(r.statusCode, 404);
    const trust = await anon.call('GET', '/trust');
    assert.equal(trust.statusCode, 200);
  });
});
