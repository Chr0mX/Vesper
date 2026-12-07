import crypto from 'node:crypto';
import { body, certParts, children, nul, octet, oid, oidToString, raw, readTlv, seq, type Tlv } from '../util/der.js';
import { errInfo, logger, safeUrl } from '../diag.js';

const log = logger('signing');

export type RevocationStatus = 'good' | 'revoked' | 'unknown';

export interface OcspResult {
  status: RevocationStatus;
  /** Human readable explanation; for "unknown" it says why the check failed. */
  detail: string;
  checkedAt: number;
  revokedAt: string | null;
  thisUpdate: string | null;
  nextUpdate: string | null;
}

const SIG_ALGS: Record<string, string> = {
  '1.2.840.113549.1.1.5': 'sha1',
  '1.2.840.113549.1.1.11': 'sha256',
  '1.2.840.113549.1.1.12': 'sha384',
  '1.2.840.113549.1.1.13': 'sha512',
  '1.2.840.10045.4.3.2': 'sha256',
  '1.2.840.10045.4.3.3': 'sha384',
  '1.2.840.10045.4.3.4': 'sha512',
};

export function buildOcspRequest(certDer: Buffer, issuerDer: Buffer): { der: Buffer; nameHash: Buffer; keyHash: Buffer; serial: Buffer } {
  const leaf = certParts(certDer);
  const issuer = certParts(issuerDer);
  const nameHash = crypto.createHash('sha1').update(leaf.issuerDer).digest();
  const keyHash = crypto.createHash('sha1').update(issuer.publicKeyBits).digest();
  const certId = seq(seq(oid('1.3.14.3.2.26'), nul()), octet(nameHash), octet(keyHash), leaf.serialDer);
  const der = seq(seq(seq(seq(certId))));
  return { der, nameHash, keyHash, serial: leaf.serialBody };
}

function genTime(buf: Buffer, t: Tlv): string {
  const s = body(buf, t).toString('latin1');
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(s);
  return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z` : s;
}

/** Parses and verifies an OCSP response for the certificate described by `req`. */
export function parseOcspResponse(resp: Buffer, req: ReturnType<typeof buildOcspRequest>, issuerDer: Buffer): OcspResult {
  const base = { checkedAt: Date.now(), revokedAt: null, thisUpdate: null, nextUpdate: null };
  const top = readTlv(resp, 0);
  const [statusTlv, bytesTlv] = children(resp, top);
  const status = body(resp, statusTlv)[0];
  if (status !== 0) {
    const names = ['successful', 'malformedRequest', 'internalError', 'tryLater', '', 'sigRequired', 'unauthorized'];
    return { ...base, status: 'unknown', detail: `OCSP responder answered ${names[status] ?? `status ${status}`}` };
  }
  if (!bytesTlv) return { ...base, status: 'unknown', detail: 'OCSP response has no body' };
  const rb = children(resp, bytesTlv)[0];
  const [typeTlv, octetTlv] = children(resp, rb);
  if (oidToString(body(resp, typeTlv)) !== '1.3.6.1.5.5.7.48.1.1') return { ...base, status: 'unknown', detail: 'Unsupported OCSP response type' };
  const basic = Buffer.from(body(resp, octetTlv));
  const bTop = readTlv(basic, 0);
  const bKids = children(basic, bTop);
  const tbs = bKids[0];
  const sigAlg = SIG_ALGS[oidToString(body(basic, children(basic, bKids[1])[0]))];
  const sigBits = body(basic, bKids[2]).subarray(1);
  const certsTlv = bKids.find((k) => k.tag === 0xa0);

  // Signature: by the issuer itself or by a responder certificate the issuer signed.
  const issuer = new crypto.X509Certificate(issuerDer);
  const candidates: crypto.X509Certificate[] = [issuer];
  if (certsTlv) {
    for (const c of children(basic, children(basic, certsTlv)[0])) {
      try {
        const x = new crypto.X509Certificate(raw(basic, c));
        if (x.checkIssued(issuer) && x.verify(issuer.publicKey)) candidates.push(x);
      } catch (e) {
        log.warn('OCSP response carries a certificate that could not be parsed or checked; ignoring it', { err: errInfo(e).message });
      }
    }
  }
  const tbsRaw = raw(basic, tbs);
  const verified = !!sigAlg && candidates.some((c) => {
    try {
      return crypto.verify(sigAlg, tbsRaw, c.publicKey, sigBits);
    } catch (e) {
      log.warn('OCSP signature check threw; treating the response as unverified', { err: errInfo(e).message });
      return false;
    }
  });
  if (!verified) log.warn('OCSP response signature was not verified', { candidates: candidates.length, hasSigAlg: !!sigAlg });
  if (!verified) return { ...base, status: 'unknown', detail: 'The OCSP response signature could not be verified' };

  const tbsKids = children(basic, tbs);
  let i = 0;
  if (tbsKids[0].tag === 0xa0) i++; // version
  i++; // responderID
  i++; // producedAt
  const responses = children(basic, tbsKids[i]);
  for (const single of responses) {
    const sk = children(basic, single);
    const certId = children(basic, sk[0]);
    const nameHash = body(basic, certId[1]);
    const keyHash = body(basic, certId[2]);
    const serial = body(basic, certId[3]);
    if (!nameHash.equals(req.nameHash) || !keyHash.equals(req.keyHash) || !serial.equals(req.serial)) continue;
    const st = sk[1];
    const thisUpdate = genTime(basic, sk[2]);
    const nextTlv = sk.slice(3).find((t) => t.tag === 0xa0);
    const nextUpdate = nextTlv ? genTime(basic, children(basic, nextTlv)[0]) : null;
    if (st.tag === 0x80) return { ...base, status: 'good', detail: 'Valid according to OCSP', thisUpdate, nextUpdate };
    if (st.tag === 0xa1) {
      const revokedAt = genTime(basic, children(basic, st)[0]);
      return { ...base, status: 'revoked', detail: `Revoked on ${revokedAt}`, revokedAt, thisUpdate, nextUpdate };
    }
    return { ...base, status: 'unknown', detail: 'The OCSP responder does not know this certificate', thisUpdate, nextUpdate };
  }
  return { ...base, status: 'unknown', detail: 'The OCSP response does not cover this certificate' };
}

/** Queries the certificate's OCSP responder. Network or format failures give status "unknown", never "good". */
export async function checkOcsp(certDer: Buffer, issuerDer: Buffer, url: string, timeoutMs = 10000): Promise<OcspResult> {
  const base = { checkedAt: Date.now(), revokedAt: null, thisUpdate: null, nextUpdate: null };
  if (!/^https?:\/\//.test(url)) return { ...base, status: 'unknown', detail: 'The certificate has no usable OCSP address' };
  try {
    const req = buildOcspRequest(certDer, issuerDer);
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/ocsp-request', accept: 'application/ocsp-response' },
      body: new Uint8Array(req.der),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { ...base, status: 'unknown', detail: `OCSP responder returned HTTP ${res.status}` };
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 1 << 20) return { ...base, status: 'unknown', detail: 'OCSP response is too large' };
    return parseOcspResponse(buf, req, issuerDer);
  } catch (e) {
    log.warn('OCSP request failed; revocation status is unknown', { responder: safeUrl(url), err: errInfo(e) });
    return { ...base, status: 'unknown', detail: `OCSP check failed: ${(e as Error).message}` };
  }
}

