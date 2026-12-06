import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import forge from 'node-forge';
import { SharedPortListener, portAvailable } from '../src/http/listener.js';

function selfSigned() {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date(Date.now() - 60_000);
  cert.validity.notAfter = new Date(Date.now() + 86_400_000);
  cert.setSubject([{ name: 'commonName', value: 'localhost' }]);
  cert.setIssuer([{ name: 'commonName', value: 'localhost' }]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  return { key: forge.pki.privateKeyToPem(keys.privateKey), cert: forge.pki.certificateToPem(cert) };
}

const echo = (tag: string) => (req: http.IncomingMessage, res: http.ServerResponse) => {
  let n = 0;
  req.on('data', (c: Buffer) => (n += c.length));
  req.on('end', () => res.end(`${tag} ${req.url} ${n} ${req.socket.remoteAddress}`));
};

function request(mod: typeof http | typeof https, url: string, agent: http.Agent, body?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = mod.request(url, { method: body ? 'POST' : 'GET', agent, rejectUnauthorized: false } as https.RequestOptions, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => resolve(d));
    });
    r.on('error', reject);
    if (body) r.write(body);
    r.end();
  });
}

async function freePort(): Promise<number> {
  for (let p = 20000 + Math.floor(Math.random() * 20000); ; p++) if (await portAvailable('127.0.0.1', p)) return p;
}

test('HTTP and HTTPS share one port, keep the client address, and the port can be moved', async () => {
  const hs = https.createServer(selfSigned(), echo('https'));
  const hp = http.createServer(echo('http'));
  const listener = new SharedPortListener('127.0.0.1', hs, hp);
  const port = await freePort();
  await listener.listen(port);
  const httpAgent = new http.Agent({ keepAlive: true });
  const httpsAgent = new https.Agent({ keepAlive: true, rejectUnauthorized: false });
  const big = 'x'.repeat(300_000);
  try {
    assert.equal(await request(http, `http://127.0.0.1:${port}/trust`, httpAgent), 'http /trust 0 127.0.0.1');
    assert.equal(await request(https, `https://127.0.0.1:${port}/app`, httpsAgent), 'https /app 0 127.0.0.1');
    assert.equal(await request(https, `https://127.0.0.1:${port}/up`, httpsAgent, big), `https /up ${big.length} 127.0.0.1`);
    assert.equal(await request(http, `http://127.0.0.1:${port}/up`, httpAgent, big), `http /up ${big.length} 127.0.0.1`);
    // Kept-alive connections carry further requests.
    assert.equal(await request(https, `https://127.0.0.1:${port}/again`, httpsAgent), 'https /again 0 127.0.0.1');

    assert.equal(await portAvailable('127.0.0.1', port), false);
    const next = await freePort();
    await listener.move(next);
    assert.equal(listener.port, next);
    assert.equal(await request(https, `https://127.0.0.1:${next}/moved`, new https.Agent({ rejectUnauthorized: false })), 'https /moved 0 127.0.0.1');
    await assert.rejects(request(http, `http://127.0.0.1:${port}/old`, new http.Agent()));
  } finally {
    httpAgent.destroy();
    httpsAgent.destroy();
    await listener.close();
  }
});
