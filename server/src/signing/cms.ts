import crypto from 'node:crypto';
import { certParts, ctx, intSmall, nul, octet, oid, seq, setOfSorted, set, tlv, utcTime } from '../util/der.js';

const OID = {
  data: '1.2.840.113549.1.7.1',
  signedData: '1.2.840.113549.1.7.2',
  sha256: '2.16.840.1.101.3.4.2.1',
  rsaEncryption: '1.2.840.113549.1.1.1',
  ecdsaWithSha256: '1.2.840.10045.4.3.2',
  contentType: '1.2.840.113549.1.9.3',
  messageDigest: '1.2.840.113549.1.9.4',
  signingTime: '1.2.840.113549.1.9.5',
  appleCdHashes: '1.2.840.113635.100.9.1',
  appleCdHashes2: '1.2.840.113635.100.9.2',
};

export interface CmsSigner {
  certDer: Buffer;
  privateKey: crypto.KeyObject;
  /** Intermediate and root certificates to embed (DER). */
  chainDer: Buffer[];
}

export interface CodeSignCmsInput {
  /** The primary code directory blob; it is the detached content that gets signed. */
  primaryCd: Buffer;
  /** XML plist {cdhashes: [<data> per code directory]} */
  cdHashesPlist: string;
  /** Full SHA-256 code directory hashes for the CDHashes2 attribute. */
  cdHashes2: Buffer[];
  signingTime?: Date;
}

function attribute(type: string, ...values: Buffer[]): Buffer {
  return seq(oid(type), set(...values));
}

/**
 * Builds the detached CMS SignedData Apple code signing uses: SHA-256 digest, signed attributes
 * contentType, signingTime, messageDigest, the cdhashes plist and CDHashes2.
 */
export function buildCodeSignCms(signer: CmsSigner, input: CodeSignCmsInput): Buffer {
  const keyType = signer.privateKey.asymmetricKeyType;
  if (keyType !== 'rsa' && keyType !== 'ec') throw new Error(`Unsupported signing key type ${keyType}`);

  const digestAlg = seq(oid(OID.sha256));
  const messageDigest = crypto.createHash('sha256').update(input.primaryCd).digest();
  const attrs = [
    attribute(OID.contentType, oid(OID.data)),
    attribute(OID.signingTime, utcTime(input.signingTime ?? new Date())),
    attribute(OID.messageDigest, octet(messageDigest)),
    attribute(OID.appleCdHashes, octet(Buffer.from(input.cdHashesPlist, 'utf8'))),
    seq(oid(OID.appleCdHashes2), set(...input.cdHashes2.map((h) => seq(oid(OID.sha256), octet(h))))),
  ];
  const signedAttrsSet = setOfSorted(attrs); // tag 0x31: the bytes that are signed
  const signedAttrsImplicit = Buffer.concat([Buffer.from([0xa0]), signedAttrsSet.subarray(1)]);

  const signature = crypto.sign('sha256', signedAttrsSet, signer.privateKey);
  const sigAlg = keyType === 'rsa' ? seq(oid(OID.rsaEncryption), nul()) : seq(oid(OID.ecdsaWithSha256));

  const parts = certParts(signer.certDer);
  const signerInfo = seq(
    intSmall(1),
    seq(parts.issuerDer, parts.serialDer),
    digestAlg,
    signedAttrsImplicit,
    sigAlg,
    octet(signature),
  );

  const certs = [signer.certDer, ...signer.chainDer.filter((c) => !c.equals(signer.certDer))];
  const signedData = seq(
    intSmall(1),
    set(digestAlg),
    seq(oid(OID.data)),
    tlv(0xa0, ...certs),
    set(signerInfo),
  );
  return seq(oid(OID.signedData), ctx(0, signedData));
}

/** Plist placed in the 1.2.840.113635.100.9.1 attribute: one 20-byte truncated hash per code directory. */
export function cdHashesPlist(truncatedHashes: Buffer[]): string {
  const items = truncatedHashes.map((h) => `\t\t<data>\n\t\t${h.toString('base64')}\n\t\t</data>`).join('\n');
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
    '<plist version="1.0">\n<dict>\n\t<key>cdhashes</key>\n\t<array>\n' + items + '\n\t</array>\n</dict>\n</plist>\n'
  );
}
