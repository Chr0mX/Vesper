import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { bigFrom, bigTo, decryptAppToken, modPow, passwordKey, srpProcess, srpStart, SRP_G, SRP_N, appTokensChecksum } from '../src/apple/gsa.js';
import { deviceIdFor, md_lu, parseClientInfo, parseServerList, xcodeClientInfo } from '../src/apple/anisette.js';

const H = (...b: Buffer[]) => b.reduce((h, x) => h.update(x), crypto.createHash('sha256')).digest();

// Server side of the same SRP-6a variant, written independently from the textbook formulas.
function srpServer(passwordKeyBytes: Buffer, salt: Buffer, A: Buffer, username: string) {
  const x = bigFrom(H(salt, H(Buffer.from(':'), passwordKeyBytes)));
  const v = modPow(SRP_G, x, SRP_N);
  const Nb = bigTo(SRP_N);
  const gp = Buffer.concat([Buffer.alloc(Nb.length - 1), Buffer.from([2])]);
  const k = bigFrom(H(Nb, gp));
  const b = bigFrom(crypto.randomBytes(32));
  const B = (k * v + modPow(SRP_G, b, SRP_N)) % SRP_N;
  const u = bigFrom(H(A, bigTo(B)));
  const S = modPow((bigFrom(A) * modPow(v, u, SRP_N)) % SRP_N, b, SRP_N);
  const K = H(bigTo(S));
  const hN = H(Nb), hG = H(gp);
  const hx = Buffer.from(hN.map((n, i) => n ^ hG[i]));
  const M1 = H(hx, H(Buffer.from(username)), salt, A, bigTo(B), K);
  return { B: bigTo(B), K, M1, M2: H(A, M1, K) };
}

test('SRP client agrees with an independent server implementation', () => {
  for (const proto of ['s2k', 's2k_fo']) {
    const salt = crypto.randomBytes(16);
    const key = passwordKey('correct horse', proto, salt, 1000);
    const st = srpStart();
    assert.equal(st.A.length, 256);
    const srv = srpServer(key, salt, st.A, 'user@example.com');
    const cli = srpProcess(st, 'user@example.com', key, salt, srv.B);
    assert.deepEqual(cli.K, srv.K);
    assert.deepEqual(cli.M1, srv.M1);
    assert.deepEqual(cli.M2, srv.M2);
  }
});

test('SRP rejects a zero B and unknown password protocols', () => {
  assert.throws(() => srpProcess(srpStart(), 'u', Buffer.alloc(32), Buffer.alloc(16), bigTo(SRP_N)));
  assert.throws(() => passwordKey('p', 'md5', Buffer.alloc(16), 10));
});

test('s2k and s2k_fo derive different keys from the same password', () => {
  const salt = Buffer.alloc(16, 1);
  assert.notDeepEqual(passwordKey('pw', 's2k', salt, 10), passwordKey('pw', 's2k_fo', salt, 10));
  const expected = crypto.pbkdf2Sync(Buffer.from(crypto.createHash('sha256').update('pw').digest('hex')), salt, 10, 32, 'sha256');
  assert.deepEqual(passwordKey('pw', 's2k_fo', salt, 10), expected);
});

test('app token envelope decrypts and rejects tampering', () => {
  const sk = crypto.randomBytes(32);
  const iv = crypto.randomBytes(16);
  const c = crypto.createCipheriv('aes-256-gcm', sk, iv);
  c.setAAD(Buffer.from('XYZ'));
  const ct = Buffer.concat([c.update('hello'), c.final()]);
  const et = Buffer.concat([Buffer.from('XYZ'), iv, ct, c.getAuthTag()]);
  assert.equal(decryptAppToken(sk, et).toString(), 'hello');
  et[20] ^= 1;
  assert.throws(() => decryptAppToken(sk, et));
  assert.equal(appTokensChecksum(sk, 'a', ['b']).length, 32);
});

test('anisette helpers validate server data', () => {
  const ci = '<MacBookPro13,2> <macOS;13.1;22C65> <com.apple.AuthKit/1 (com.apple.akd/1.0)>';
  assert.deepEqual(parseClientInfo({ client_info: ci, user_agent: 'akd/1.0 CFNetwork/808.1.4' }), { clientInfo: ci, userAgent: 'akd/1.0 CFNetwork/808.1.4' });
  assert.throws(() => parseClientInfo({ client_info: 'nonsense', user_agent: 'x' }));
  assert.throws(() => parseClientInfo({ client_info: ci }));
  assert.equal(xcodeClientInfo(ci), '<MacBookPro13,2> <macOS;13.1;22C65> <com.apple.AuthKit/1 (com.apple.dt.Xcode/3594.4.19)>');
  const id = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
  assert.equal(deviceIdFor(id), '00112233-4455-6677-8899-aabbccddeeff');
  assert.equal(md_lu(id).length, 64);
  assert.deepEqual(parseServerList(['https://a.example/', { name: 'B', address: 'http://localhost:6969' }, 'ftp://x', 42]), [
    { name: 'a.example', url: 'https://a.example' },
    { name: 'B', url: 'http://localhost:6969' },
  ]);
  assert.deepEqual(parseServerList({ servers: [{ url: 'https://c.example' }] }), [{ name: 'c.example', url: 'https://c.example' }]);
});
