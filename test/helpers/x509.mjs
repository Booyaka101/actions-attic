/**
 * Minimal RFC 5280 DER/PEM X.509 v3 test certificate builder using node:crypto.
 * Produces real ECDSA P-256 SHA-256 signed certificates embedding Fulcio OIDs
 * so tests exercise X509Certificate and ASN.1 DER parsing end to end.
 */

import { generateKeyPairSync, sign } from 'node:crypto';

function derLength(len) {
  if (len < 0x80) return Buffer.from([len]);
  const bytes = [];
  for (let n = len; n > 0; n >>= 8) bytes.unshift(n & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTlv(tag, value) {
  return Buffer.concat([Buffer.from([tag]), derLength(value.length), value]);
}

const seq = (...items) => derTlv(0x30, Buffer.concat(items));
const set = (...items) => derTlv(0x31, Buffer.concat(items));
const utf8 = (s) => derTlv(0x0c, Buffer.from(s, 'utf8'));
const ia5 = (s) => derTlv(0x16, Buffer.from(s, 'ascii'));
const octet = (buf) => derTlv(0x04, buf);
const oid = (dotted) => {
  const parts = dotted.split('.').map(Number);
  const out = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i++) {
    let v = parts[i];
    const enc = [v & 0x7f];
    while ((v >>= 7) > 0) enc.unshift((v & 0x7f) | 0x80);
    out.push(...enc);
  }
  return derTlv(0x06, Buffer.from(out));
};

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const spki = publicKey.export({ type: 'spki', format: 'der' });

/** Build a signed X.509 v3 certificate carrying the requested OID -> string extensions. */
export function makeFulcioCert(extensions = {}, { critical = false, serial = 1, encoding = 'utf8' } = {}) {
  // ecdsa-with-SHA256: 1.2.840.10045.4.3.2
  const sigAlg = seq(oid('1.2.840.10045.4.3.2'));
  const name = seq(set(seq(oid('2.5.4.3'), utf8('fulcio-test'))));
  const validity = seq(derTlv(0x17, Buffer.from('260101000000Z')), derTlv(0x17, Buffer.from('360101000000Z')));

  const encodeValue = (value) => {
    if (encoding === 'ia5') return octet(ia5(value));
    if (encoding === 'nested-octet') return octet(octet(utf8(value)));
    return octet(utf8(value));
  };

  const extItems = Object.entries(extensions).map(([extOid, value]) => {
    const parts = [oid(extOid)];
    if (critical) parts.push(derTlv(0x01, Buffer.from([0xff])));
    parts.push(encodeValue(value));
    return seq(...parts);
  });

  const tbsParts = [
    derTlv(0xa0, derTlv(0x02, Buffer.from([2]))), // version v3
    derTlv(0x02, Buffer.from([serial])),
    sigAlg,
    name,
    validity,
    name,
    spki,
  ];
  if (extItems.length > 0) tbsParts.push(derTlv(0xa3, seq(...extItems)));
  const tbs = seq(...tbsParts);

  const signature = sign('sha256', tbs, privateKey);
  const bitString = derTlv(0x03, Buffer.concat([Buffer.from([0x00]), signature]));
  const der = seq(tbs, sigAlg, bitString);

  const b64 = der.toString('base64');
  const lines = b64.match(/.{1,64}/g)?.join('\n') ?? b64;
  const pem = `-----BEGIN CERTIFICATE-----\n${lines}\n-----END CERTIFICATE-----\n`;

  return {
    der,
    derBase64: b64,
    pem,
    pemBase64: Buffer.from(pem, 'utf8').toString('base64'),
    publicKey,
  };
}
