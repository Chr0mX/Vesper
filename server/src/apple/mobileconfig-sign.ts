import forge from 'node-forge';

/**
 * Wraps a configuration profile's XML in a CMS (PKCS#7) SignedData structure, as iOS expects for
 * a signed .mobileconfig, using Vesper's own local CA certificate and key as the signer identity.
 * iOS shows the profile as "Verified" only on a device that already trusts this CA (the same CA
 * a device trusts to install the server's HTTPS certificate, via /ca/vesper.mobileconfig) — this
 * is not an Apple-issued signature, and a device that hasn't installed the CA still sees
 * "Not Verified", exactly as it would for any other signer it doesn't trust.
 */
export function signMobileconfig(xml: Buffer, ca: { certPem: string; keyPem: string }): Buffer {
  const cert = forge.pki.certificateFromPem(ca.certPem);
  const key = forge.pki.privateKeyFromPem(ca.keyPem);
  const p7 = forge.pkcs7.createSignedData();
  p7.content = forge.util.createBuffer(xml.toString('binary'), 'raw');
  p7.addCertificate(cert);
  p7.addSigner({
    key,
    certificate: cert,
    digestAlgorithm: forge.pki.oids.sha256,
    authenticatedAttributes: [
      { type: forge.pki.oids.contentType, value: forge.pki.oids.data },
      { type: forge.pki.oids.messageDigest },
      { type: forge.pki.oids.signingTime },
    ],
  });
  p7.sign();
  return Buffer.from(forge.asn1.toDer(p7.toAsn1()).getBytes(), 'binary');
}
