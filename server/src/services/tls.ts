import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import forge from 'node-forge';
import type { AppContext } from '../context.js';
import { buildXmlPlist } from '../util/plist.js';

const CA_KEY_PURPOSE = 'local-ca-key';
const SERVER_KEY_PURPOSE = 'server-tls-key';

export interface TlsMaterial {
  key: string;
  cert: string;
  ca: string | null;
}

export interface TlsStatus {
  mode: string;
  enabled: boolean;
  names: string[];
  caFingerprint: string | null;
  serverNotAfter: string | null;
  note: string;
}

function lanAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
  }
  return out;
}

function toForgeKey(pem: string) {
  return forge.pki.privateKeyFromPem(pem);
}

function genRsa(): { privatePem: string; publicPem: string } {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    privatePem: privateKey.export({ type: 'pkcs1', format: 'pem' }) as string,
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }) as string,
  };
}

function serial(): string {
  const b = crypto.randomBytes(16);
  b[0] &= 0x7f;
  return b.toString('hex');
}

/** Local certificate authority for LAN HTTPS (section 2.3.1), or administrator-provided certificate files. */
export class TlsService {
  private material: TlsMaterial | null = null;
  private status: TlsStatus = { mode: 'none', enabled: false, names: [], caFingerprint: null, serverNotAfter: null, note: '' };
  /** Set by the HTTPS listener so a reissued certificate is used without a restart. */
  onChange: ((m: TlsMaterial) => void) | null = null;

  constructor(private ctx: AppContext) {}

  private file(name: string) {
    return path.join(this.ctx.cfg.paths.secrets, name);
  }

  wantedNames(): string[] {
    const host = os.hostname();
    const names = new Set(['localhost', '127.0.0.1', host, `${host}.local`, ...lanAddresses(), ...this.ctx.cfg.tls.extraNames]);
    try {
      const u = this.ctx.cfg.server.publicBaseUrl ? new URL(this.ctx.cfg.server.publicBaseUrl) : null;
      if (u) names.add(u.hostname);
    } catch {
      /* invalid URL is reported by config validation */
    }
    return [...names].filter(Boolean);
  }

  load(): TlsMaterial | null {
    const { mode } = this.ctx.cfg.tls;
    if (mode === 'none') {
      this.status = { mode, enabled: false, names: [], caFingerprint: null, serverNotAfter: null, note: 'HTTPS is off. Service workers, installing the PWA, push notifications and over-the-air app installation need trusted HTTPS.' };
      return null;
    }
    if (mode === 'files') {
      const key = fs.readFileSync(this.ctx.cfg.tls.keyFile, 'utf8');
      const cert = fs.readFileSync(this.ctx.cfg.tls.certFile, 'utf8');
      const x = new crypto.X509Certificate(cert);
      this.material = { key, cert, ca: null };
      this.status = { mode, enabled: true, names: (x.subjectAltName ?? '').split(', ').map((s) => s.replace(/^(DNS|IP Address):/, '')), caFingerprint: null, serverNotAfter: new Date(x.validTo).toISOString(), note: 'Using the configured certificate files' };
      return this.material;
    }
    this.ensureCa();
    this.ensureServerCert(false);
    return this.material;
  }

  getMaterial(): TlsMaterial | null {
    return this.material;
  }

  getStatus(): TlsStatus {
    return this.status;
  }

  private ensureCa() {
    if (fs.existsSync(this.file('ca.crt')) && fs.existsSync(this.file('ca.key.vsv'))) return;
    const kp = genRsa();
    const cert = forge.pki.createCertificate();
    cert.publicKey = forge.pki.publicKeyFromPem(kp.publicPem);
    cert.serialNumber = serial();
    cert.validity.notBefore = new Date(Date.now() - 86400000);
    cert.validity.notAfter = new Date(Date.now() + 10 * 365 * 86400000);
    const name = [{ name: 'commonName', value: `Vesper Local CA (${os.hostname()})` }, { name: 'organizationName', value: 'Vesper' }];
    cert.setSubject(name);
    cert.setIssuer(name);
    cert.setExtensions([
      { name: 'basicConstraints', cA: true, critical: true },
      { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true },
      { name: 'subjectKeyIdentifier' },
    ]);
    cert.sign(toForgeKey(kp.privatePem), forge.md.sha256.create());
    this.ctx.vault.writeFile(this.file('ca.key.vsv'), Buffer.from(kp.privatePem), CA_KEY_PURPOSE);
    fs.writeFileSync(this.file('ca.crt'), forge.pki.certificateToPem(cert));
    fs.rmSync(this.file('server.crt'), { force: true });
  }

  /** (Re)issues the server certificate when names changed or expiry is near. iOS accepts at most 825 days; 397 is used. */
  ensureServerCert(force: boolean) {
    const caPem = fs.readFileSync(this.file('ca.crt'), 'utf8');
    const caCert = forge.pki.certificateFromPem(caPem);
    const names = this.wantedNames();
    let reissue = force || !fs.existsSync(this.file('server.crt')) || !fs.existsSync(this.file('server.key.vsv'));
    if (!reissue) {
      const x = new crypto.X509Certificate(fs.readFileSync(this.file('server.crt')));
      const have = new Set((x.subjectAltName ?? '').split(', ').map((s) => s.replace(/^(DNS|IP Address):/, '')));
      if (names.some((n) => !have.has(n))) reissue = true;
      if (new Date(x.validTo).getTime() - Date.now() < 30 * 86400000) reissue = true;
      if (!x.checkIssued(new crypto.X509Certificate(caPem))) reissue = true;
    }
    if (reissue) {
      const kp = genRsa();
      const cert = forge.pki.createCertificate();
      cert.publicKey = forge.pki.publicKeyFromPem(kp.publicPem);
      cert.serialNumber = serial();
      cert.validity.notBefore = new Date(Date.now() - 86400000);
      cert.validity.notAfter = new Date(Date.now() + 397 * 86400000);
      cert.setSubject([{ name: 'commonName', value: names.find((n) => !/^\d+\.\d+\.\d+\.\d+$/.test(n) && n !== 'localhost') ?? 'vesper' }]);
      cert.setIssuer(caCert.subject.attributes);
      cert.setExtensions([
        { name: 'basicConstraints', cA: false, critical: true },
        { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
        { name: 'extKeyUsage', serverAuth: true },
        { name: 'subjectAltName', altNames: names.map((n) => (/^\d+\.\d+\.\d+\.\d+$/.test(n) ? { type: 7, ip: n } : { type: 2, value: n })) },
        { name: 'subjectKeyIdentifier' },
      ]);
      const caKey = this.ctx.vault.readFile(this.file('ca.key.vsv'), CA_KEY_PURPOSE).toString('utf8');
      cert.sign(toForgeKey(caKey), forge.md.sha256.create());
      this.ctx.vault.writeFile(this.file('server.key.vsv'), Buffer.from(kp.privatePem), SERVER_KEY_PURPOSE);
      fs.writeFileSync(this.file('server.crt'), forge.pki.certificateToPem(cert));
    }
    const certPem = fs.readFileSync(this.file('server.crt'), 'utf8');
    const keyPem = this.ctx.vault.readFile(this.file('server.key.vsv'), SERVER_KEY_PURPOSE).toString('utf8');
    this.material = { key: keyPem, cert: `${certPem}${caPem}`, ca: caPem };
    const x = new crypto.X509Certificate(certPem);
    this.status = {
      mode: 'local-ca',
      enabled: true,
      names,
      caFingerprint: new crypto.X509Certificate(caPem).fingerprint256,
      serverNotAfter: new Date(x.validTo).toISOString(),
      note: 'Install and trust the Vesper CA on each device (Settings → General → About → Certificate Trust Settings)',
    };
    if (reissue && this.onChange) this.onChange(this.material);
    return reissue;
  }

  caPem(): string | null {
    return fs.existsSync(this.file('ca.crt')) ? fs.readFileSync(this.file('ca.crt'), 'utf8') : null;
  }

  /** The local CA's own certificate and private key, for signing things other than the server's TLS certificate (e.g. a CMS-signed profile). Only present in local-ca mode. */
  caMaterial(): { certPem: string; keyPem: string } | null {
    if (this.ctx.cfg.tls.mode !== 'local-ca' || !fs.existsSync(this.file('ca.crt')) || !fs.existsSync(this.file('ca.key.vsv'))) return null;
    return { certPem: fs.readFileSync(this.file('ca.crt'), 'utf8'), keyPem: this.ctx.vault.readFile(this.file('ca.key.vsv'), CA_KEY_PURPOSE).toString('utf8') };
  }

  caDer(): Buffer | null {
    const pem = this.caPem();
    return pem ? Buffer.from(forge.asn1.toDer(forge.pki.certificateToAsn1(forge.pki.certificateFromPem(pem))).getBytes(), 'binary') : null;
  }

  /** Configuration profile that installs the local CA as a root certificate on iOS. Unsigned (shown as "Not Verified"). */
  mobileconfig(): Buffer | null {
    const der = this.caDer();
    if (!der) return null;
    const fp = crypto.createHash('sha256').update(der).digest('hex').toUpperCase();
    const uuid = (seed: string) => {
      const h = crypto.createHash('sha256').update(seed).digest('hex');
      return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`.toUpperCase();
    };
    return Buffer.from(buildXmlPlist({
      PayloadContent: [{
        PayloadCertificateFileName: 'vesper-ca.cer',
        PayloadContent: der,
        PayloadDescription: 'Adds the Vesper local certificate authority',
        PayloadDisplayName: `Vesper Local CA (${os.hostname()})`,
        PayloadIdentifier: `org.vesper.localca.${fp.slice(0, 16)}`,
        PayloadType: 'com.apple.security.root',
        PayloadUUID: uuid(`cert${fp}`),
        PayloadVersion: 1,
      }],
      PayloadDescription: 'Lets this device trust the HTTPS certificate of your Vesper server',
      PayloadDisplayName: 'Vesper HTTPS trust',
      PayloadIdentifier: `org.vesper.trust.${fp.slice(0, 16)}`,
      PayloadRemovalDisallowed: false,
      PayloadType: 'Configuration',
      PayloadUUID: uuid(`profile${fp}`),
      PayloadVersion: 1,
    }));
  }
}
