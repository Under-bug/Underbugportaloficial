import tls from 'node:tls';
import { X509Certificate } from 'node:crypto';
import type { ToolContext, ToolRunner } from './pipeline.js';
import { scoreChecks } from './scoring.js';
import { normalizeTarget } from './target.js';
import { createTlsProbe, TlsProbeError, type TlsProbe, type TlsProbeResult, type TlsVersionName } from './tls.js';
import { ToolError, type ToolCheck, type ToolRunnerOutput } from './types.js';

/**
 * Ferramenta de certificado HTTPS ("Parte 2 — Certificado HTTPS" da especificação).
 *
 * Conexões reais ao alvo (`node:tls`, porta 443, SNI = domínio), sempre aos IPs que o pipeline já validou como públicos
 * (`context.addresses`). A confiança vem do handshake com a verificação LIGADA. Sondas de diagnóstico (ler o
 * certificado quando a verificação falha, tentar TLS 1.0/1.1) não enviam dados e nunca decidem confiança.
 * A checagem HTTP→HTTPS usa `context.fetch` sem seguir redirecionamento: só lemos o `Location`, nunca o visitamos.
 */

export const WEIGHTS = {
  chain: 30,
  name: 15,
  validity: 15,
  tls13: 10,
  legacy: 15,
  key: 10,
  http_redirect: 5,
} as const;

type ScoredId = keyof typeof WEIGHTS;
type InfoId = 'issuer' | 'issued' | 'signature' | 'ocsp';
type Base = { id: string; label: string; weight: number };

const LABELS: Record<ScoredId | InfoId, string> = {
  chain: 'Cadeia de confiança',
  name: 'Nome do certificado',
  validity: 'Validade',
  tls13: 'TLS 1.3',
  legacy: 'Versões antigas desligadas',
  key: 'Chave forte',
  http_redirect: 'HTTP vira HTTPS',
  issuer: 'Emissor',
  issued: 'Datas do certificado',
  signature: 'Algoritmo de assinatura',
  ocsp: 'OCSP stapling',
};

const scored = (id: ScoredId): Base => ({ id, label: LABELS[id], weight: WEIGHTS[id] });
const unscored = (id: InfoId): Base => ({ id, label: LABELS[id], weight: 0 });

const DAY_MS = 86_400_000;
/** Teto da nota quando o certificado está vencido ou é de outro domínio: "leva F direto" (F é abaixo de 40). */
export const F_SCORE_CAP = 39;

// ---------------------------------------------------------------- texto vindo do servidor testado (não confiável)

function clean(text: string, max = 300): string {
  const plain = text.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return plain.length > max ? `${plain.slice(0, max - 1)}…` : plain;
}

function check(base: Base, status: ToolCheck['status'], evidence: string, explanation: string, fix?: string): ToolCheck {
  return { ...base, status, evidence, explanation, ...(fix ? { fix } : {}) };
}

function notVerified(base: Base, why: string): ToolCheck {
  return check(
    base,
    'not_verified',
    why,
    'Não foi possível verificar este item agora, então ele ficou fora da nota. Tente de novo mais tarde.',
  );
}

const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

// ---------------------------------------------------------------- erros de verificação do OpenSSL/Node

/** Códigos que significam "a conexão chegou, mas o certificado não passou na verificação". */
const CERT_ERROR_CODES = new Set([
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'CERT_UNTRUSTED',
  'CERT_REVOKED',
  'CERT_SIGNATURE_FAILURE',
  'CERT_REJECTED',
  'INVALID_CA',
  'INVALID_PURPOSE',
  'PATH_LENGTH_EXCEEDED',
  'CERT_CHAIN_TOO_LONG',
  'UNABLE_TO_DECRYPT_CERT_SIGNATURE',
  'EE_KEY_TOO_SMALL',
  'CA_KEY_TOO_SMALL',
  'CA_MD_TOO_WEAK',
  'HOSTNAME_MISMATCH',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

const DATE_ERROR_CODES = new Set(['CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID']);

const CHAIN_REASONS: Record<string, string> = {
  DEPTH_ZERO_SELF_SIGNED_CERT: 'o certificado é autoassinado (nenhuma autoridade confiável o assinou)',
  SELF_SIGNED_CERT_IN_CHAIN: 'há um certificado autoassinado na cadeia que não é de uma autoridade confiável',
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'a autoridade que assinou não é conhecida, ou o servidor não enviou a cadeia completa',
  UNABLE_TO_GET_ISSUER_CERT: 'a autoridade que assinou não é conhecida, ou o servidor não enviou a cadeia completa',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'o servidor não enviou os certificados intermediários necessários para montar a cadeia',
  CERT_UNTRUSTED: 'a autoridade da cadeia não é confiável',
  CERT_REVOKED: 'o certificado foi revogado',
  CERT_SIGNATURE_FAILURE: 'a assinatura do certificado não confere',
  CERT_REJECTED: 'a autoridade da cadeia foi rejeitada',
  INVALID_CA: 'um certificado da cadeia não é de uma autoridade válida',
  INVALID_PURPOSE: 'o certificado não é válido para uso em sites',
  PATH_LENGTH_EXCEEDED: 'a cadeia é mais longa do que o permitido',
  CERT_CHAIN_TOO_LONG: 'a cadeia é mais longa do que o permitido',
  UNABLE_TO_DECRYPT_CERT_SIGNATURE: 'não foi possível validar a assinatura do certificado',
  EE_KEY_TOO_SMALL: 'a chave do certificado é pequena demais',
  CA_KEY_TOO_SMALL: 'a chave de uma autoridade da cadeia é pequena demais',
  CA_MD_TOO_WEAK: 'um certificado da cadeia usa assinatura fraca',
};

// ---------------------------------------------------------------- certificado

interface CertInfo {
  x509: X509Certificate;
  validFrom: number;
  validTo: number;
  dnsNames: string[];
}

function parseCertificate(der: Uint8Array | null): CertInfo | null {
  if (!der) return null;
  try {
    const x509 = new X509Certificate(der);
    const san = x509.subjectAltName ?? '';
    const dnsNames = san
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part.startsWith('DNS:'))
      .map((part) => part.slice(4).trim().replace(/^"|"$/g, ''));
    return { x509, validFrom: Date.parse(x509.validFrom), validTo: Date.parse(x509.validTo), dnsNames };
  } catch {
    return null;
  }
}

/** Primeiro OID do campo signatureAlgorithm do certificado (DER). Sem dependências: leitura mínima de ASN.1. */
function signatureOid(der: Uint8Array): string | null {
  let pos = 0;
  const readHeader = (): { tag: number; length: number; start: number } | null => {
    if (pos + 2 > der.length) return null;
    const tag = der[pos++];
    let length = der[pos++];
    if (length & 0x80) {
      const count = length & 0x7f;
      if (count === 0 || count > 4 || pos + count > der.length) return null;
      length = 0;
      for (let i = 0; i < count; i += 1) length = length * 256 + der[pos++];
    }
    return { tag, length, start: pos };
  };
  const certificate = readHeader(); // Certificate ::= SEQUENCE
  if (!certificate || certificate.tag !== 0x30) return null;
  const tbs = readHeader(); // tbsCertificate
  if (!tbs || tbs.tag !== 0x30) return null;
  pos = tbs.start + tbs.length;
  const algorithm = readHeader(); // signatureAlgorithm ::= SEQUENCE { OID, ... }
  if (!algorithm || algorithm.tag !== 0x30) return null;
  const oid = readHeader();
  if (!oid || oid.tag !== 0x06 || oid.length === 0 || oid.start + oid.length > der.length) return null;
  const bytes = der.subarray(oid.start, oid.start + oid.length);
  const parts: number[] = [Math.floor(bytes[0] / 40), bytes[0] % 40];
  let value = 0;
  for (let i = 1; i < bytes.length; i += 1) {
    value = value * 128 + (bytes[i] & 0x7f);
    if ((bytes[i] & 0x80) === 0) {
      parts.push(value);
      value = 0;
    }
  }
  return parts.join('.');
}

const SIGNATURE_NAMES: Record<string, string> = {
  '1.2.840.113549.1.1.5': 'RSA com SHA-1',
  '1.2.840.113549.1.1.11': 'RSA com SHA-256',
  '1.2.840.113549.1.1.12': 'RSA com SHA-384',
  '1.2.840.113549.1.1.13': 'RSA com SHA-512',
  '1.2.840.113549.1.1.10': 'RSASSA-PSS',
  '1.2.840.10045.4.1': 'ECDSA com SHA-1',
  '1.2.840.10045.4.3.2': 'ECDSA com SHA-256',
  '1.2.840.10045.4.3.3': 'ECDSA com SHA-384',
  '1.2.840.10045.4.3.4': 'ECDSA com SHA-512',
  '1.3.101.112': 'Ed25519',
  '1.3.101.113': 'Ed448',
};

// ---------------------------------------------------------------- verificações

type Handshake = { ok: TlsProbeResult } | { error: TlsProbeError };

function checkChain(strict: Handshake): ToolCheck {
  const base = scored('chain');
  const fix = 'Instale um certificado emitido por uma autoridade pública (como Let’s Encrypt) e configure o servidor para enviar também os certificados intermediários.';
  if ('ok' in strict) {
    return check(base, 'ok', 'Cadeia validada até uma autoridade confiável.', 'Os navegadores confiam neste certificado e não mostram alerta ao visitante.');
  }
  const code = strict.error.code;
  // O nome diferente só é detectado depois de a cadeia ser aceita: aqui a cadeia está boa.
  if (code === 'ERR_TLS_CERT_ALTNAME_INVALID' || code === 'HOSTNAME_MISMATCH') {
    return check(base, 'ok', 'Cadeia validada até uma autoridade confiável.', 'A cadeia é confiável; o problema deste certificado é o nome (veja o item "Nome do certificado").');
  }
  if (DATE_ERROR_CODES.has(code)) {
    return notVerified(
      base,
      code === 'CERT_HAS_EXPIRED'
        ? 'O certificado (ou um intermediário) está vencido e a verificação para no primeiro erro, então a cadeia não pôde ser avaliada.'
        : 'O certificado (ou um intermediário) ainda não é válido e a verificação para no primeiro erro, então a cadeia não pôde ser avaliada.',
    );
  }
  if (CERT_ERROR_CODES.has(code)) {
    return check(
      base,
      'fail',
      clean(`${code}: ${CHAIN_REASONS[code] ?? 'a cadeia não passou na verificação'}`, 300),
      'Os navegadores mostram um alerta de "site não seguro" e muitos visitantes desistem de entrar.',
      fix,
    );
  }
  return notVerified(base, `A verificação terminou com um erro que não sabemos classificar (${clean(code, 60)}).`);
}

function checkName(hostname: string, cert: CertInfo | null): ToolCheck {
  const base = scored('name');
  if (!cert) return notVerified(base, 'Não foi possível ler o certificado apresentado pelo servidor.');
  const names = cert.dnsNames;
  // A especificação compara com o SAN. Navegadores modernos ignoram o CN; o Node ainda cai para ele, então exigimos SAN.
  if (names.length === 0) {
    return check(
      base,
      'fail',
      'O certificado não tem nomes alternativos (SAN) do tipo DNS.',
      'Os navegadores modernos ignoram o campo CN e recusam certificados sem SAN: o visitante vê um alerta de segurança.',
      'Emita um certificado que inclua este domínio nos nomes alternativos (SAN).',
    );
  }
  const shown = names.length > 0 ? names.slice(0, 10).join(', ') + (names.length > 10 ? ` e mais ${names.length - 10}` : '') : 'nenhum nome DNS';
  let error: Error | undefined;
  try {
    error = tls.checkServerIdentity(hostname, cert.x509.toLegacyObject() as unknown as tls.PeerCertificate);
  } catch {
    return notVerified(base, 'Não foi possível comparar o nome do certificado.');
  }
  if (!error) {
    return check(base, 'ok', `${hostname} está coberto por: ${clean(shown, 260)}`, 'O nome do site confere com o certificado.');
  }
  return check(
    base,
    'fail',
    `${hostname} não está em: ${clean(shown, 260)}`,
    'O certificado foi emitido para outro nome. O navegador mostra um alerta de segurança ao visitante.',
    'Emita um certificado que inclua este domínio (e o www, se usado) nos nomes alternativos (SAN).',
  );
}

interface ValidityResult {
  check: ToolCheck;
  broken: boolean;
}

function checkValidity(cert: CertInfo | null, now: number): ValidityResult {
  const base = scored('validity');
  if (!cert || Number.isNaN(cert.validFrom) || Number.isNaN(cert.validTo)) {
    return { check: notVerified(base, 'Não foi possível ler as datas do certificado.'), broken: false };
  }
  const period = `válido de ${isoDay(cert.validFrom)} até ${isoDay(cert.validTo)}`;
  const fix = 'Renove o certificado e, se possível, automatize a renovação.';
  if (now < cert.validFrom) {
    return {
      broken: true,
      check: check(base, 'fail', `Ainda não é válido: ${period}.`, 'O certificado ainda não entrou em vigor. O navegador mostra alerta de segurança.', fix),
    };
  }
  if (now >= cert.validTo) {
    const days = Math.floor((now - cert.validTo) / DAY_MS);
    return {
      broken: true,
      check: check(
        base,
        'fail',
        `Vencido há ${days} dia(s): ${period}.`,
        'Com o certificado vencido, todos os visitantes veem um alerta de "site não seguro".',
        fix,
      ),
    };
  }
  const days = Math.floor((cert.validTo - now) / DAY_MS);
  const evidence = `Restam ${days} dia(s): ${period}.`;
  if (days >= 30) return { broken: false, check: check(base, 'ok', evidence, 'O certificado tem folga de validade.') };
  if (days >= 8) {
    return {
      broken: false,
      check: check(base, 'partial', evidence, `O certificado vence em ${days} dias. Sem renovação, os visitantes vão ver um alerta de "site não seguro".`, fix),
    };
  }
  return {
    broken: false,
    check: check(base, 'weak', evidence, `O certificado vence em ${days} dia(s). Sem renovação, os visitantes vão ver um alerta de "site não seguro".`, fix),
  };
}

function checkTls13(handshake: TlsProbeResult | null): ToolCheck {
  const base = scored('tls13');
  if (!handshake || !handshake.protocol) return notVerified(base, 'Não foi possível concluir uma conexão TLS para medir a versão.');
  const cipher = handshake.cipher ? ` (${clean(handshake.cipher, 60)})` : '';
  if (handshake.protocol === 'TLSv1.3') {
    return check(base, 'ok', `Negociado ${handshake.protocol}${cipher}.`, 'O servidor aceita a versão mais moderna e segura do TLS.');
  }
  if (handshake.protocol === 'TLSv1.2') {
    return check(
      base,
      'partial',
      `Negociado ${handshake.protocol}${cipher}; o servidor não aceitou TLS 1.3.`,
      'TLS 1.2 ainda é considerado seguro, mas o TLS 1.3 é mais rápido e remove configurações fracas.',
      'Habilite o TLS 1.3 no servidor web ou na CDN.',
    );
  }
  return check(base, 'fail', `Negociado ${clean(handshake.protocol, 30)}.`, 'Esta versão do TLS é antiga e insegura.', 'Habilite TLS 1.2 e 1.3.');
}

export type LegacyOutcome = 'accepted' | 'refused' | 'untestable';

/**
 * ÚNICA prova aceita de que o SERVIDOR recusou a versão: o alerta TLS "protocol_version" (número 70) RECEBIDO do peer.
 * O OpenSSL o relata como `ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION` ("tlsv1 alert protocol version ... SSL alert number 70");
 * os erros gerados localmente (`ERR_SSL_UNSUPPORTED_PROTOCOL`, `ERR_SSL_NO_PROTOCOLS_AVAILABLE`) têm outros códigos.
 * Falha de handshake, cifra incompatível, reset de conexão, WAF e erro de rede são ambíguos e NÃO provam recusa.
 */
const PEER_VERSION_ALERT_CODE = 'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION';
const PEER_VERSION_ALERT_MESSAGE = /alert protocol version|alert number 70/i;

function isPeerVersionAlert(error: TlsProbeError): boolean {
  return error.code === PEER_VERSION_ALERT_CODE && PEER_VERSION_ALERT_MESSAGE.test(error.message);
}

/**
 * Classifica o resultado de uma tentativa com TLS antigo.
 *  - accepted: o handshake terminou NEGOCIANDO exatamente a versão testada;
 *  - refused: só com o alerta de versão vindo do servidor (ver acima);
 *  - untestable: todo o resto. Qualquer dúvida é "não testável", nunca "recusada".
 */
export function classifyLegacyProbe(version: TlsVersionName, outcome: { result: TlsProbeResult } | { error: TlsProbeError }): LegacyOutcome {
  if ('result' in outcome) return outcome.result.protocol === version ? 'accepted' : 'untestable';
  return isPeerVersionAlert(outcome.error) ? 'refused' : 'untestable';
}

const LEGACY_VERSIONS = ['TLSv1', 'TLSv1.1'] as const;
const LEGACY_NAMES: Record<string, string> = { TLSv1: 'TLS 1.0', 'TLSv1.1': 'TLS 1.1' };

function checkLegacy(outcomes: Array<{ version: string; outcome: LegacyOutcome }>): ToolCheck {
  const base = scored('legacy');
  const fix = 'Desligue TLS 1.0 e 1.1 no servidor web ou na CDN (deixe só TLS 1.2 e 1.3).';
  const describe = (item: { version: string; outcome: LegacyOutcome }) =>
    `${LEGACY_NAMES[item.version] ?? item.version}: ${item.outcome === 'accepted' ? 'aceito' : item.outcome === 'refused' ? 'recusado' : 'não testado'}`;
  const evidence = outcomes.map(describe).join(' · ');
  const accepted = outcomes.filter((item) => item.outcome === 'accepted');
  if (accepted.length > 0) {
    return check(
      base,
      'fail',
      evidence,
      `O servidor ainda aceita ${accepted.map((item) => LEGACY_NAMES[item.version] ?? item.version).join(' e ')}, versões antigas com falhas conhecidas.`,
      fix,
    );
  }
  if (outcomes.every((item) => item.outcome === 'refused')) {
    return check(base, 'ok', evidence, 'O servidor recusa TLS 1.0 e 1.1.');
  }
  return notVerified(base, `${evidence}. Não conseguimos testar todas as versões antigas daqui, então este item ficou fora da nota.`);
}

const CURVE_BITS: Record<string, number> = {
  prime256v1: 256,
  secp256r1: 256,
  'P-256': 256,
  secp384r1: 384,
  'P-384': 384,
  secp521r1: 521,
  'P-521': 521,
  secp256k1: 256,
  brainpoolP256r1: 256,
  brainpoolP384r1: 384,
  brainpoolP512r1: 512,
  secp224r1: 224,
  secp192r1: 192,
  prime192v1: 192,
};

function checkKey(cert: CertInfo | null): ToolCheck {
  const base = scored('key');
  if (!cert) return notVerified(base, 'Não foi possível ler o certificado apresentado pelo servidor.');
  const fix = 'Gere uma nova chave RSA de pelo menos 2048 bits (ou ECDSA de pelo menos 256 bits) e emita o certificado de novo.';
  const key = cert.x509.publicKey;
  const type = key.asymmetricKeyType;
  const details = key.asymmetricKeyDetails;
  if (type === 'rsa' || type === 'rsa-pss') {
    const bits = details?.modulusLength;
    if (!bits) return notVerified(base, 'Não foi possível medir o tamanho da chave RSA.');
    return bits >= 2048
      ? check(base, 'ok', `RSA de ${bits} bits.`, 'O tamanho da chave é adequado.')
      : check(base, 'fail', `RSA de ${bits} bits.`, 'Chaves RSA abaixo de 2048 bits são consideradas fracas.', fix);
  }
  if (type === 'ec') {
    const curve = details?.namedCurve;
    const bits = curve ? CURVE_BITS[curve] : undefined;
    if (!curve || !bits) return notVerified(base, `Curva elíptica não reconhecida (${clean(curve ?? 'desconhecida', 40)}).`);
    return bits >= 256
      ? check(base, 'ok', `ECDSA de ${bits} bits (${curve}).`, 'O tamanho da chave é adequado.')
      : check(base, 'fail', `ECDSA de ${bits} bits (${curve}).`, 'Chaves ECDSA abaixo de 256 bits são consideradas fracas.', fix);
  }
  if (type === 'ed25519' || type === 'ed448') {
    return check(base, 'ok', `${type === 'ed25519' ? 'Ed25519' : 'Ed448'}.`, 'Algoritmo moderno com segurança equivalente ou superior a ECDSA de 256 bits.');
  }
  if (type === 'dsa') {
    return check(base, 'fail', 'DSA.', 'DSA é um algoritmo obsoleto para certificados de sites.', fix);
  }
  return notVerified(base, `Tipo de chave não reconhecido (${clean(String(type), 40)}).`);
}

// ---------------------------------------------------------------- HTTP → HTTPS

async function checkHttpRedirect(context: ToolContext, timeoutMs: number): Promise<ToolCheck> {
  const base = scored('http_redirect');
  const fix = 'Configure o servidor para responder a http:// com um redirecionamento permanente (301 ou 308) para https://.';
  let result: Awaited<ReturnType<ToolContext['fetch']>>;
  try {
    // followRedirects: false: só lemos o Location. O destino NUNCA é visitado.
    result = await context.fetch(`http://${context.target}/`, { method: 'GET', timeoutMs, maxBytes: 0, followRedirects: false });
  } catch (error) {
    if (context.signal.aborted) throw new ToolError('target_timeout');
    const code = error instanceof ToolError ? error.code : 'target_unreachable';
    return notVerified(
      base,
      code === 'target_timeout'
        ? 'O site não respondeu em HTTP (porta 80) a tempo.'
        : 'Não conseguimos conectar em HTTP (porta 80); o site pode não atender nessa porta.',
    );
  }

  const status = result.status;
  const redirecting = [301, 302, 303, 307, 308].includes(status);
  const rawLocation = result.headers.location;
  const location = Array.isArray(rawLocation) ? rawLocation[0] : rawLocation;
  if (!redirecting || !location) {
    return check(
      base,
      'fail',
      redirecting ? `HTTP ${status} sem destino (Location).` : `HTTP ${status} em http://${context.target}/, sem redirecionamento.`,
      'Quem digita o endereço sem https:// continua em uma conexão sem criptografia.',
      fix,
    );
  }

  let destination: URL;
  try {
    destination = new URL(location, `http://${context.target}/`);
  } catch {
    return check(base, 'fail', `HTTP ${status} com destino inválido.`, 'O redirecionamento não aponta para um endereço válido.', fix);
  }
  const shown = `${destination.protocol}//${destination.host}${destination.pathname}`; // sem parâmetros
  const evidence = `HTTP ${status} → ${clean(shown, 200)}`;
  if (destination.protocol !== 'https:') {
    return check(base, 'fail', evidence, 'O redirecionamento continua em HTTP, sem criptografia.', fix);
  }
  let sameSite = destination.hostname === context.target;
  if (!sameSite) {
    try {
      sameSite = normalizeTarget(destination.hostname).registrableDomain === context.registrableDomain;
    } catch {
      sameSite = false;
    }
  }
  if (!sameSite) {
    return check(
      base,
      'partial',
      evidence,
      'O site redireciona para HTTPS, mas em outro domínio; não dá para confirmar que este domínio força HTTPS por conta própria.',
      fix,
    );
  }
  if (status === 301 || status === 308) {
    return check(base, 'ok', evidence, 'Quem acessa por http:// é levado para a versão segura do mesmo site, de forma permanente.');
  }
  return check(
    base,
    'partial',
    evidence,
    `O redirecionamento ${status} é temporário: o navegador não guarda a regra e repete o caminho inseguro a cada visita.`,
    'Troque por um redirecionamento permanente (301 ou 308).',
  );
}

// ---------------------------------------------------------------- informativos

function issuerText(cert: CertInfo): string {
  return clean(cert.x509.issuer.split('\n').filter(Boolean).join(', '), 200);
}

function infoChecks(cert: CertInfo | null, der: Uint8Array | null, handshake: TlsProbeResult | null): ToolCheck[] {
  const noCert = (base: Base) => check(base, 'info', 'Não foi possível ler o certificado.', 'Informativo, fora da nota.');
  const issuer = unscored('issuer');
  const issued = unscored('issued');
  const signature = unscored('signature');
  const ocsp = unscored('ocsp');

  let signatureCheck: ToolCheck;
  const oid = der ? signatureOid(der) : null;
  if (!cert || !oid) signatureCheck = noCert(signature);
  else {
    const name = SIGNATURE_NAMES[oid];
    signatureCheck = check(
      signature,
      'info',
      name ?? `Não identificado (OID ${oid})`,
      oid === '1.2.840.113549.1.1.5' || oid === '1.2.840.10045.4.1'
        ? 'Informativo, fora da nota: SHA-1 é considerado fraco para assinaturas de certificado.'
        : 'Informativo, fora da nota: algoritmo usado pela autoridade para assinar o certificado.',
    );
  }

  return [
    cert ? check(issuer, 'info', issuerText(cert), 'Informativo, fora da nota: autoridade que emitiu o certificado.') : noCert(issuer),
    cert && !Number.isNaN(cert.validFrom) && !Number.isNaN(cert.validTo)
      ? check(issued, 'info', `Emitido em ${isoDay(cert.validFrom)}; vence em ${isoDay(cert.validTo)}.`, 'Informativo, fora da nota.')
      : noCert(issued),
    signatureCheck,
    handshake
      ? check(
          ocsp,
          'info',
          handshake.ocspStapled ? 'O servidor entrega a resposta OCSP junto da conexão.' : 'O servidor não entregou resposta OCSP junto da conexão.',
          'Informativo, fora da nota: com OCSP stapling o navegador confirma que o certificado não foi revogado sem consultar a autoridade.',
        )
      : check(ocsp, 'info', 'Não foi possível concluir uma conexão para medir.', 'Informativo, fora da nota.'),
  ];
}

// ---------------------------------------------------------------- runner

export interface CertRunnerOptions {
  /** Padrão: sonda `node:tls` real. Injetável nos testes. */
  probe?: TlsProbe;
  /** Prazo de cada sonda (padrão 5000 ms, o limite por verificação da especificação). */
  timeoutMs?: number;
}

/**
 * Uma nova tentativa, só para conexão derrubada no meio do handshake (ECONNRESET, que é rápido). Nunca para timeout
 * (gastaria o prazo) e nunca nas sondas de versão antiga, onde o reset significa "recusado".
 */
async function withOneRetry<T>(attempt: () => Promise<T>, signal: AbortSignal): Promise<T> {
  try {
    return await attempt();
  } catch (error) {
    if (error instanceof TlsProbeError && error.code === 'ECONNRESET' && !signal.aborted) return attempt();
    throw error;
  }
}

const CTA_LOW = { label: 'Corrigir estes alertas com um especialista', href: '/contato' } as const;
const CTA_HIGH = { label: 'Falar com especialista', href: '/contato' } as const;
const MAX_ADDRESSES = 4;

export function createCertRunner(options: CertRunnerOptions = {}): ToolRunner {
  const probe = options.probe ?? createTlsProbe();
  const timeoutMs = options.timeoutMs ?? 5000;

  return async function certRunner(context: ToolContext): Promise<ToolRunnerOutput> {
    const { signal, target } = context;
    const addresses = context.addresses.slice(0, MAX_ADDRESSES);
    if (addresses.length === 0) throw new ToolError('domain_not_found');

    const run = (ip: string, family: 4 | 6, extra: { verify: boolean } & Partial<Parameters<TlsProbe>[0]>) =>
      probe({ hostname: target, ip, family, timeoutMs, signal, ...extra });
    const aborted = () => signal.aborted;

    // 1) Handshake com a verificação LIGADA: é ele que decide a confiança. Tenta cada IP validado até um responder TLS.
    let strict: Handshake | undefined;
    let chosen = addresses[0];
    let lastError: TlsProbeError | undefined;
    for (const address of addresses) {
      if (aborted()) throw new ToolError('target_timeout');
      try {
        strict = { ok: await withOneRetry(() => run(address.ip, address.family, { verify: true, requestOcsp: true }), signal) };
        chosen = address;
        break;
      } catch (error) {
        if (aborted()) throw new ToolError('target_timeout');
        if (!(error instanceof TlsProbeError)) throw error;
        if (CERT_ERROR_CODES.has(error.code)) {
          // A conexão TLS aconteceu; o que falhou foi o certificado. Não adianta tentar outro IP: é o que o servidor apresenta.
          strict = { error };
          chosen = address;
          break;
        }
        lastError = error;
      }
    }
    if (!strict) {
      throw new ToolError(lastError?.code === 'ETIMEDOUT' ? 'target_timeout' : 'target_unreachable');
    }

    // O handshake confiável terminou: a cadeia já pode ser anunciada ao fluxo ao vivo.
    const chainCheck = checkChain(strict);
    context.onCheck?.({ ...chainCheck });

    // 2) Sondas independentes, em paralelo, todas sob o mesmo sinal de abort.
    const legacyTasks = LEGACY_VERSIONS.map(async (version) => {
      try {
        const result = await run(chosen.ip, chosen.family, { verify: false, legacyCiphers: true, minVersion: version, maxVersion: version });
        return { version, outcome: classifyLegacyProbe(version, { result }) };
      } catch (error) {
        if (aborted()) throw new ToolError('target_timeout');
        if (!(error instanceof TlsProbeError)) throw error;
        return { version, outcome: classifyLegacyProbe(version, { error }) };
      }
    });
    const diagnosticTask: Promise<TlsProbeResult | null> =
      'ok' in strict
        ? Promise.resolve(null)
        : withOneRetry(() => run(chosen.ip, chosen.family, { verify: false, requestOcsp: true }), signal).catch((error: unknown) => {
            if (aborted()) throw new ToolError('target_timeout');
            if (!(error instanceof TlsProbeError)) throw error;
            return null; // não conseguimos ler o certificado rejeitado: os itens que dependem dele ficam "não verificados"
          });

    // Cada sonda anuncia o seu item assim que termina, sem esperar as outras.
    const legacyDone = Promise.all(legacyTasks).then((legacy) => {
      if (!aborted()) context.onCheck?.({ ...checkLegacy(legacy) });
      return legacy;
    });
    const redirectDone = checkHttpRedirect(context, timeoutMs).then((check) => {
      if (!aborted()) context.onCheck?.({ ...check });
      return check;
    });
    // Certificado e dados do handshake: do handshake confiável, ou do de diagnóstico quando a verificação falhou.
    const certDone = diagnosticTask.then((diagnostic) => {
      const handshake = 'ok' in strict ? strict.ok : diagnostic;
      const der = handshake?.certificate ?? null;
      const cert = parseCertificate(der);
      const validity = checkValidity(cert, context.now().getTime());
      const nameCheck = checkName(target, cert);
      const tls13 = checkTls13(handshake);
      const key = checkKey(cert);
      const info = infoChecks(cert, der, handshake);
      if (!aborted()) for (const check of [nameCheck, validity.check, tls13, key, ...info]) context.onCheck?.({ ...check });
      return { validity, nameCheck, tls13, key, info };
    });

    const [legacy, derived, redirectCheck] = await Promise.all([legacyDone, certDone, redirectDone]);
    if (aborted()) throw new ToolError('target_timeout');

    const { validity, nameCheck } = derived;
    const checks: ToolCheck[] = [
      chainCheck,
      nameCheck,
      validity.check,
      derived.tls13,
      checkLegacy(legacy),
      derived.key,
      redirectCheck,
      ...derived.info,
    ];

    const total = scoreChecks(checks);
    // "Certificado vencido ou de outro domínio leva F direto, porque o navegador já mostra alerta ao visitante."
    const forcedF = validity.broken || nameCheck.status === 'fail';
    const score = total ? (forcedF ? Math.min(total.score, F_SCORE_CAP) : total.score) : null;
    const grade = total ? (forcedF ? 'F' : total.grade) : null;
    return {
      score,
      grade,
      checks,
      notVerified: checks.filter((item) => item.status === 'not_verified').map((item) => item.id),
      ...(total && score !== null ? { cta: score < 75 ? { ...CTA_LOW } : { ...CTA_HIGH } } : {}),
    };
  };
}
