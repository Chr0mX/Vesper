import crypto from 'node:crypto';
import forge from 'node-forge';
import { APPLE_CA_PEMS } from './apple-ca.js';
import { errInfo, logger } from '../diag.js';

const log = logger('signing');

export interface CertificateInfo {
  commonName: string;
  teamId: string | null;
  teamName: string | null;
  serial: string;
  issuerCN: string;
  notBefore: Date;
  notAfter: Date;
  sha1: string;
  certType: string;
  ocspUrl: string | null;
  caIssuersUrl: string | null;
}

export interface SigningIdentity {
  certDer: Buffer;
  privateKey: crypto.KeyObject | null;
  /** CA certificates shipped inside the .p12 (DER). */
  bundledChain: Buffer[];
  info: CertificateInfo;
}

function attr(name: forge.pki.Certificate['subject'], short: string): string | null {
  const a = name.getField(short);
  return a ? String(a.value) : null;
}

function certTypeFromCN(cn: string): string {
  const m = /^(Apple Development|Apple Distribution|iPhone Developer|iPhone Distribution|iOS Development|iOS Distribution|Developer ID Application)\s*:/i.exec(cn);
  return m ? m[1] : 'Unknown';
}

function extensionUrl(cert: forge.pki.Certificate, method: 'ocsp' | 'caIssuers'): string | null {
  // forge does not decode authorityInfoAccess; read it from the raw extension value.
  const ext = cert.extensions.find((e: any) => e.id === '1.3.6.1.5.5.7.1.1') as any;
  if (!ext?.value) return null;
  const wanted = method === 'ocsp' ? '1.3.6.1.5.5.7.48.1' : '1.3.6.1.5.5.7.48.2';
  try {
    const asn = forge.asn1.fromDer(ext.value);
    for (const ad of asn.value as forge.asn1.Asn1[]) {
      const [m, loc] = ad.value as forge.asn1.Asn1[];
      if (forge.asn1.derToOid(m.value as string) === wanted && loc.type === 6) return String(loc.value);
    }
  } catch (e) {
    log.debug('AIA extension of the certificate could not be parsed; the issuer will not be fetched from it', { err: errInfo(e).message });
    return null;
  }
  return null;
}

export function describeCertificate(der: Buffer): CertificateInfo {
  const cert = forge.pki.certificateFromAsn1(forge.asn1.fromDer(der.toString('binary')));
  const cn = attr(cert.subject, 'CN') ?? '';
  return {
    commonName: cn,
    teamId: attr(cert.subject, 'OU'),
    teamName: attr(cert.subject, 'O'),
    serial: cert.serialNumber.toUpperCase(),
    issuerCN: attr(cert.issuer, 'CN') ?? '',
    notBefore: cert.validity.notBefore,
    notAfter: cert.validity.notAfter,
    sha1: crypto.createHash('sha1').update(der).digest('hex').toUpperCase(),
    certType: certTypeFromCN(cn),
    ocspUrl: extensionUrl(cert, 'ocsp'),
    caIssuersUrl: extensionUrl(cert, 'caIssuers'),
  };
}

function bags(p12: forge.pkcs12.Pkcs12Pfx, type: string): forge.pkcs12.Bag[] {
  return p12.getBags({ bagType: type })[type] ?? [];
}

export class P12Error extends Error {}

/** Parses a .p12. A blank password is tried both as "" and as no password (both forms exist in the wild). */
export function parseP12(data: Buffer, password: string): SigningIdentity {
  let p12: forge.pkcs12.Pkcs12Pfx | null = null;
  const asn = forge.asn1.fromDer(data.toString('binary'));
  const attempts: (string | null)[] = password ? [password] : ['', null];
  let lastError: unknown = null;
  for (const pw of attempts) {
    try {
      p12 = forge.pkcs12.pkcs12FromAsn1(asn, false, pw as string);
      break;
    } catch (e) {
      lastError = e;
      log.debug('p12 open attempt failed', { attempt: attempts.indexOf(pw) + 1, of: attempts.length, usedPassword: pw !== '' && pw !== undefined, err: errInfo(e).message });
    }
  }
  if (!p12) {
    log.warn('the p12 could not be opened with any password attempt', { attempts: attempts.length, err: errInfo(lastError).message });
    const msg = String((lastError as Error)?.message ?? lastError);
    throw new P12Error(/MAC|password|decrypt/i.test(msg) ? 'The certificate password is incorrect' : `Unable to read the .p12 file: ${msg}`);
  }

  const keyBags = [...bags(p12, forge.pki.oids.pkcs8ShroudedKeyBag), ...bags(p12, forge.pki.oids.keyBag)];
  const certBags = bags(p12, forge.pki.oids.certBag).filter((b) => b.cert);
  if (!certBags.length) throw new P12Error('The .p12 contains no certificate');

  const certDers = certBags.map((b) => Buffer.from(forge.asn1.toDer(forge.pki.certificateToAsn1(b.cert!)).getBytes(), 'binary'));
  let privateKey: crypto.KeyObject | null = null;
  let leafIndex = 0;
  if (keyBags.length && keyBags[0].key) {
    const pem = forge.pki.privateKeyToPem(keyBags[0].key);
    privateKey = crypto.createPrivateKey(pem);
    const pub = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
    const idx = certDers.findIndex((d) => publicKeyOf(d).equals(pub));
    if (idx < 0) throw new P12Error('The private key in the .p12 does not match any certificate in it');
    leafIndex = idx;
  } else if (keyBags.length) {
    throw new P12Error('The private key in the .p12 could not be decoded (unsupported key format)');
  }
  const certDer = certDers[leafIndex];
  return {
    certDer,
    privateKey,
    bundledChain: certDers.filter((_, i) => i !== leafIndex),
    info: describeCertificate(certDer),
  };
}

function publicKeyOf(certDer: Buffer): Buffer {
  const x = new crypto.X509Certificate(certDer);
  return x.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
}

let appleCas: crypto.X509Certificate[] | null = null;
function appleCaCerts(): crypto.X509Certificate[] {
  appleCas ??= APPLE_CA_PEMS.map((c) => new crypto.X509Certificate(c.pem));
  return appleCas;
}

/**
 * Builds the chain to embed in signatures: issuers from the .p12 when they actually issued the
 * leaf, otherwise Apple's matching WWDR intermediate, then the Apple root that issued it.
 * Every link is checked by signature, not by name.
 */
export function buildChain(identity: SigningIdentity): { chain: Buffer[]; complete: boolean; note: string } {
  const pool = [...identity.bundledChain.map((d) => new crypto.X509Certificate(d)), ...appleCaCerts()];
  const chain: crypto.X509Certificate[] = [];
  let current = new crypto.X509Certificate(identity.certDer);
  for (let depth = 0; depth < 5; depth++) {
    if (current.checkIssued(current) && current.verify(current.publicKey)) break; // self-signed root
    const issuer = pool.find((c) => !chain.includes(c) && current.checkIssued(c) && current.verify(c.publicKey));
    if (!issuer) {
      return {
        chain: chain.map((c) => c.raw),
        complete: false,
        note: `No issuer found for "${current.subject.replace(/\n/g, ', ')}"`,
      };
    }
    chain.push(issuer);
    current = issuer;
  }
  return { chain: chain.map((c) => c.raw), complete: true, note: 'Chain verified to a self-signed root' };
}

export function sha1Hex(der: Buffer): string {
  return crypto.createHash('sha1').update(der).digest('hex').toUpperCase();
}
