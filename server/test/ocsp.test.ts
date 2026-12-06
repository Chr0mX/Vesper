import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import forge from 'node-forge';
import { derOf, testPki } from './helpers/pki.js';
import { checkOcsp } from '../src/signing/ocsp.js';

const hasOpenssl = spawnSync('openssl', ['version']).status === 0;

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
}

async function withResponder(revoked: boolean, fn: (url: string) => Promise<void>) {
  const pki = testPki();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vesper-ocsp-'));
  const pem = (c: forge.pki.Certificate) => forge.pki.certificateToPem(c);
  fs.writeFileSync(path.join(dir, 'ca.pem'), pem(pki.inter));
  fs.writeFileSync(path.join(dir, 'ca.key'), forge.pki.privateKeyToPem(pki.interKey));
  const exp = pki.leaf.validity.notAfter.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z';
  const line = revoked ? `R\t${exp}\t240101000000Z\t${pki.leaf.serialNumber.toUpperCase()}\tunknown\t/CN=x\n` : `V\t${exp}\t\t${pki.leaf.serialNumber.toUpperCase()}\tunknown\t/CN=x\n`;
  fs.writeFileSync(path.join(dir, 'index.txt'), line);
  const port = await freePort();
  const proc: ChildProcess = spawn('openssl', ['ocsp', '-index', path.join(dir, 'index.txt'), '-port', String(port), '-rsigner', path.join(dir, 'ca.pem'), '-rkey', path.join(dir, 'ca.key'), '-CA', path.join(dir, 'ca.pem'), '-nrequest', '1'], { stdio: 'ignore' });
  try {
    await new Promise((r) => setTimeout(r, 600));
    await fn(`http://127.0.0.1:${port}/`);
  } finally {
    proc.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('OCSP good status from openssl responder', { skip: !hasOpenssl }, async () => {
  await withResponder(false, async (url) => {
    const r = await checkOcsp(derOf(testPki().leaf), derOf(testPki().inter), url);
    assert.equal(r.status, 'good', r.detail);
  });
});

test('OCSP revoked status from openssl responder', { skip: !hasOpenssl }, async () => {
  await withResponder(true, async (url) => {
    const r = await checkOcsp(derOf(testPki().leaf), derOf(testPki().inter), url);
    assert.equal(r.status, 'revoked', r.detail);
  });
});

test('OCSP failure is unknown, not good', async () => {
  const r = await checkOcsp(derOf(testPki().leaf), derOf(testPki().inter), 'http://127.0.0.1:1/', 2000);
  assert.equal(r.status, 'unknown');
});
