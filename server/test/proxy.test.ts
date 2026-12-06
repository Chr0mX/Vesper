import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultConfig, resolvePaths, validateConfig, fastifyTrustProxy } from '../src/config.js';
import { createContext } from '../src/bootstrap.js';
import { buildApp } from '../src/app.js';
import { publicOrigin } from '../src/routes/jobs.js';

/** Behind Cloudflare and Nginx Proxy Manager: public name, HTTPS decided by the proxy, no redirect loop. */

/** Generated per run, so no password is written into the repository. */
const PASSWORD = `${crypto.randomBytes(12).toString('base64url')}-Aa1`;
const NPM = '192.0.2.10';
const PROXIED = { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'sign.example.test', 'x-forwarded-for': '203.0.113.9', host: 'sign.example.test' };

test('reverse proxy: public origin, no redirect loop, secure cookies, trusted peers only', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vesper-proxy-'));
  const cfg = resolvePaths(defaultConfig(dir));
  cfg.tls.mode = 'local-ca';
  cfg.server.port = 8443;
  cfg.server.trustedProxies = [NPM];
  assert.deepEqual(validateConfig(cfg), []);
  assert.deepEqual(fastifyTrustProxy(cfg), [NPM]);
  const { ctx } = createContext(cfg);
  ctx.tls.load();
  // Plain HTTP application with the HTTPS redirect on, as for a plain-HTTP connection while TLS is configured.
  const http = await buildApp(ctx, { secure: false, redirectToHttps: true });
  http.get('/ca/_origin', async (req) => ({ origin: publicOrigin(ctx, req) }));
  t.after(async () => {
    await http.close();
    ctx.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await t.test('a plain request is redirected to the address and port it used', async () => {
    const r = await http.inject({ method: 'GET', url: '/ipas', headers: { host: '192.0.2.50:8443' }, remoteAddress: '192.0.2.99' });
    assert.equal(r.statusCode, 302);
    assert.equal(r.headers.location, 'https://192.0.2.50:8443/ipas');
  });

  await t.test('X-Forwarded-Proto https from the trusted proxy is not redirected again', async () => {
    const r = await http.inject({ method: 'GET', url: '/ipas', headers: PROXIED, remoteAddress: NPM });
    assert.notEqual(r.statusCode, 302, r.headers.location as string);
    assert.match(String(r.headers['strict-transport-security']), /max-age/);
  });

  await t.test('the same headers from an untrusted client are ignored', async () => {
    const r = await http.inject({ method: 'GET', url: '/ipas', headers: { ...PROXIED, host: '192.0.2.50:8443' }, remoteAddress: '192.0.2.99' });
    assert.equal(r.statusCode, 302);
    assert.equal(r.headers.location, 'https://192.0.2.50:8443/ipas');
  });

  await t.test('the trust page names the public address behind the proxy and the LAN address directly', async () => {
    const viaProxy = await http.inject({ method: 'GET', url: '/trust', headers: PROXIED, remoteAddress: NPM });
    assert.equal(viaProxy.statusCode, 200);
    assert.ok(viaProxy.body.includes('https://sign.example.test/'));
    const direct = await http.inject({ method: 'GET', url: '/trust', headers: { host: '192.0.2.50:8443' }, remoteAddress: '192.0.2.99' });
    assert.ok(direct.body.includes('https://192.0.2.50:8443/'));
    assert.ok(!direct.body.includes('example.test'));
  });

  await t.test('install links use the public name behind the proxy, the LAN address directly, and the configured URL as fallback', async () => {
    const origin = async (headers: Record<string, string>, remoteAddress: string) => (await http.inject({ method: 'GET', url: '/ca/_origin', headers, remoteAddress })).json().origin;
    assert.equal(await origin(PROXIED, NPM), 'https://sign.example.test');
    assert.equal(await origin({ host: '192.0.2.50:8443' }, '192.0.2.99'), null);
    ctx.cfg.server.publicBaseUrl = 'https://sign.example.test';
    assert.equal(await origin({ host: '192.0.2.50:8443' }, '192.0.2.99'), 'https://sign.example.test');
    ctx.cfg.server.publicBaseUrl = '';
  });

  await t.test('a malformed forwarded host is not copied into a link', async () => {
    const r = await http.inject({ method: 'GET', url: '/trust', headers: { ...PROXIED, 'x-forwarded-host': 'evil.example/"><script>' }, remoteAddress: NPM });
    assert.ok(!r.body.includes('evil.example'));
  });

  await t.test('the session cookie is Secure when the proxy terminated HTTPS, and the client address is the forwarded one', async () => {
    const r = await http.inject({ method: 'POST', url: '/api/setup', payload: { username: 'admin', password: PASSWORD }, headers: PROXIED, remoteAddress: NPM });
    assert.equal(r.statusCode, 200, r.body);
    const cookie = String(([] as string[]).concat(r.headers['set-cookie'] as string | string[])[0]);
    assert.match(cookie, /; Secure/i);
    assert.match(cookie, /HttpOnly/i);
    const audit = ctx.db.get("SELECT ip FROM audit WHERE action = 'setup.complete'");
    assert.equal(audit?.ip, '203.0.113.9');
  });
});

test('trustedProxies are validated', () => {
  const cfg = defaultConfig(os.tmpdir());
  cfg.server.trustedProxies = ['192.168.1.0/24', '::1', 'not-an-ip', '10.0.0.1/40'];
  const errors = validateConfig(cfg);
  assert.equal(errors.length, 2);
  assert.ok(errors.some((e) => e.includes('not-an-ip')) && errors.some((e) => e.includes('10.0.0.1/40')));
});
