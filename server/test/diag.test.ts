import test from 'node:test';
import assert from 'node:assert/strict';
import { errInfo, fingerprint, logger, proxyHeaders, redactText, safeUrl } from '../src/diag.js';

const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-ab';

test('redactText removes PEM blocks, even truncated ones', () => {
  const pem = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0B\n-----END PRIVATE KEY-----';
  assert.equal(redactText(`key: ${pem} done`), 'key: [PEM redacted] done');
  assert.ok(!redactText('x -----BEGIN RSA PRIVATE KEY-----\nMIIabc').includes('MIIabc'));
});

test('redactText shortens install and UDID path tokens but keeps the route', () => {
  const out = redactText(`GET /install/${TOKEN}/manifest.plist and /udid/profile/${TOKEN}`);
  assert.ok(!out.includes(TOKEN));
  assert.match(out, /\/install\/AbCd…\[40 chars\]\/manifest\.plist/);
  assert.match(out, /\/udid\/profile\/AbCd…\[40 chars\]/);
});

test('redactText hides bearer tokens, sensitive query values and key=value secrets', () => {
  assert.equal(redactText('Authorization: Bearer abcdef123456789'), 'Authorization: Bearer [redacted]');
  assert.equal(redactText('https://x.test/a?ok=1&token=SECRETVALUE&b=2'), 'https://x.test/a?ok=1&token=[redacted]&b=2');
  const out = redactText('keyPem: "hunter2hunter2" password=swordfish adsid=12345678');
  assert.ok(!/hunter2|swordfish|12345678/.test(out));
});

test('redactText replaces long encoded blobs but leaves ordinary text', () => {
  const blob = 'A'.repeat(300);
  assert.equal(redactText(`cert ${blob}`), 'cert [300-char blob]');
  assert.equal(redactText('profile Vesper Dev expires in 6 days'), 'profile Vesper Dev expires in 6 days');
});

test('safeUrl handles empty input and strips tokens', () => {
  assert.equal(safeUrl(undefined), '-');
  assert.ok(!safeUrl(`https://sign.example/install/${TOKEN}/app.ipa`).includes(TOKEN));
  assert.equal(safeUrl('https://sign.example/ca/_origin'), 'https://sign.example/ca/_origin');
});

test('fingerprint is stable, short and one-way', () => {
  assert.equal(fingerprint('abc'), fingerprint(Buffer.from('abc')));
  assert.equal(fingerprint('abc').length, 12);
  assert.equal(fingerprint(null), '-');
});

test('errInfo keeps name, code, stack and cause, and redacts secrets inside them', () => {
  const inner = Object.assign(new Error('inner password=topsecret1'), { code: 'EACCES' });
  const outer = new Error('outer', { cause: inner });
  const info = errInfo(outer);
  assert.equal(info.message, 'outer');
  assert.equal(info.cause?.code, 'EACCES');
  assert.ok(!JSON.stringify(info).includes('topsecret1'));
  assert.ok((info.stack ?? '').split('\n').length <= 8);
  assert.deepEqual(errInfo('plain'), { name: 'string', message: 'plain' });
});

test('proxyHeaders never exposes cookies or authorization', () => {
  const h = proxyHeaders({ 'user-agent': 'iOS/18', range: 'bytes=0-9', cookie: 'sid=1', authorization: 'Bearer x', 'cf-ray': 'abc', 'x-forwarded-proto': 'https' });
  const text = JSON.stringify(h);
  assert.ok(!/sid=1|Bearer/.test(text));
  assert.equal(h.range, 'bytes=0-9');
  assert.equal(h.cf, 'cloudflare');
});

test('logger writes one redacted line per call to the right stream', () => {
  const out: string[] = [];
  const err: string[] = [];
  const o = console.log;
  const e = console.error;
  console.log = (m: string) => out.push(m);
  console.error = (m: string) => err.push(m);
  try {
    const l = logger('t', { job: 7 });
    l.info('hello', { url: `/install/${TOKEN}/x`, ok: true });
    l.warn('careful');
    l.debug('hidden');
  } finally {
    console.log = o;
    console.error = e;
  }
  assert.equal(out.length, 1);
  assert.match(out[0], /^\[vesper\] INFO\s+t: hello \| job=7 /);
  assert.ok(!out[0].includes(TOKEN));
  assert.equal(err.length, 1);
  assert.match(err[0], /WARN\s+t: careful/);
});
