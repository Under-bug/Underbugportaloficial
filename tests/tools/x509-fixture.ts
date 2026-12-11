import crypto from 'node:crypto';

/**
 * Gerador mínimo de certificados X.509 SÓ PARA TESTES (nada daqui é importado fora de tests/).
 * Monta o DER à mão e assina com `node:crypto`, então os testes criam certificados reais (válidos, vencidos, de outro
 * nome, RSA/ECDSA, com cadeia própria) sem depender de openssl nem de rede. As chaves são geradas na hora e descartadas.
 */

const lengthBytes = (n: number): number[] => (n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : [0x82, n >> 8, n & 0xff]);
const tlv = (tag: number, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag, ...lengthBytes(body.length)]), body]);
};
const seq = (...parts: Buffer[]) => tlv(0x30, ...parts);
const set = (...parts: Buffer[]) => tlv(0x31, ...parts);
const integer = (bytes: Buffer) => tlv(0x02, bytes[0] & 0x80 ? Buffer.concat([Buffer.from([0]), bytes]) : bytes);
const octets = (body: Buffer) => tlv(0x04, body);
const bool = (value: boolean) => tlv(0x01, Buffer.from([value ? 0xff : 0x00]));

function oid(text: string): Buffer {
  const parts = text.split('.').map(Number);
  const bytes: number[] = [parts[0] * 40 + parts[1]];
  for (const part of parts.slice(2)) {
    const chunk = [part & 0x7f];
    let rest = part >> 7;
    while (rest > 0) {
      chunk.unshift((rest & 0x7f) | 0x80);
      rest >>= 7;
    }
    bytes.push(...chunk);
  }
  return tlv(0x06, Buffer.from(bytes));
}

function utcTime(date: Date): Buffer {
  const pad = (n: number) => String(n).padStart(2, '0');
  const text = `${pad(date.getUTCFullYear() % 100)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return tlv(0x17, Buffer.from(text, 'ascii'));
}

const name = (commonName: string) => seq(set(seq(oid('2.5.4.3'), tlv(0x0c, Buffer.from(commonName, 'utf8')))));

export type KeyKind = 'rsa2048' | 'rsa1024' | 'ec256' | 'ec384' | 'ec224';

const keyCache = new Map<KeyKind, crypto.KeyObject>();

/** Uma chave por tipo, reaproveitada na suíte (gerar RSA a cada teste deixaria tudo lento). */
export function keyOf(kind: KeyKind): crypto.KeyObject {
  const cached = keyCache.get(kind);
  if (cached) return cached;
  let key: crypto.KeyObject;
  if (kind === 'rsa2048') key = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  else if (kind === 'rsa1024') key = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey;
  else {
    const namedCurve = kind === 'ec256' ? 'prime256v1' : kind === 'ec384' ? 'secp384r1' : 'secp224r1';
    key = crypto.generateKeyPairSync('ec', { namedCurve }).privateKey;
  }
  keyCache.set(kind, key);
  return key;
}

export interface IssueOptions {
  commonName: string;
  /** Nomes DNS do SAN. Sem SAN o certificado só tem o CN. */
  san?: string[];
  key: crypto.KeyObject;
  /** Quem assina. Sem isto, o certificado é autoassinado. */
  issuer?: { commonName: string; key: crypto.KeyObject };
  ca?: boolean;
  notBefore: Date;
  notAfter: Date;
  /** Algoritmo de hash da assinatura (padrão sha256). */
  hash?: 'sha256' | 'sha384' | 'sha512' | 'sha1';
}

export interface IssuedCertificate {
  der: Buffer;
  pem: string;
  keyPem: string;
}

const SIGNATURE_OIDS = {
  rsa: { sha256: '1.2.840.113549.1.1.11', sha384: '1.2.840.113549.1.1.12', sha512: '1.2.840.113549.1.1.13', sha1: '1.2.840.113549.1.1.5' },
  ec: { sha256: '1.2.840.10045.4.3.2', sha384: '1.2.840.10045.4.3.3', sha512: '1.2.840.10045.4.3.4', sha1: '1.2.840.10045.4.1' },
} as const;

export function issueCertificate(options: IssueOptions): IssuedCertificate {
  const hash = options.hash ?? 'sha256';
  const signerKey = options.issuer?.key ?? options.key;
  const signerType = signerKey.asymmetricKeyType === 'rsa' ? 'rsa' : 'ec';
  const sigAlg = seq(oid(SIGNATURE_OIDS[signerType][hash]), ...(signerType === 'rsa' ? [tlv(0x05, Buffer.alloc(0))] : []));

  const publicKey = crypto.createPublicKey(options.key).export({ type: 'spki', format: 'der' });
  const extensions: Buffer[] = [];
  if (options.ca) {
    extensions.push(seq(oid('2.5.29.19'), bool(true), octets(seq(bool(true)))));
  }
  if (options.san && options.san.length > 0) {
    const names = options.san.map((dns) => tlv(0x82, Buffer.from(dns, 'ascii')));
    extensions.push(seq(oid('2.5.29.17'), octets(seq(...names))));
  }

  const serial = integer(Buffer.concat([Buffer.from([0x01]), crypto.randomBytes(8)]));
  const tbs = seq(
    tlv(0xa0, tlv(0x02, Buffer.from([0x02]))), // versão 3
    serial,
    sigAlg,
    name(options.issuer?.commonName ?? options.commonName),
    seq(utcTime(options.notBefore), utcTime(options.notAfter)),
    name(options.commonName),
    Buffer.from(publicKey),
    ...(extensions.length > 0 ? [tlv(0xa3, seq(...extensions))] : []),
  );
  const signature = crypto.sign(hash, tbs, signerKey);
  const der = seq(tbs, sigAlg, tlv(0x03, Buffer.concat([Buffer.from([0x00]), signature])));
  const base64 = der.toString('base64').match(/.{1,64}/g)?.join('\n') ?? '';
  return {
    der,
    pem: `-----BEGIN CERTIFICATE-----\n${base64}\n-----END CERTIFICATE-----\n`,
    keyPem: options.key.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

export const DAY = 86_400_000;
