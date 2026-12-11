import { parse } from 'tldts';
import { ToolError } from './types.js';

export interface ValidTarget {
  /** Hostname normalizado: minúsculo, em ASCII/punycode, sem ponto final. */
  hostname: string;
  /** Domínio registrável (ex.: suaempresa.com.br). Usado no limite por domínio. */
  registrableDomain: string;
}

const MAX_RAW_LENGTH = 2048;
const MAX_HOSTNAME_LENGTH = 253;
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const SCHEME = /^([a-z][a-z0-9+.-]*):\/\//i;

/** Sufixos reservados ou internos que nunca devem ser testados, mesmo que alguma lista os aceite. */
const RESERVED_SUFFIXES = [
  'localhost',
  'local',
  'internal',
  'localdomain',
  'lan',
  'home.arpa',
  'arpa',
  'test',
  'invalid',
  'example',
];

function invalid(): never {
  throw new ToolError('invalid_target');
}

/**
 * Valida e normaliza o alvo digitado. Aceita domínio com ou sem protocolo, com ou sem caminho/porta,
 * e converte IDN para punycode. Só passa domínio com sufixo público ICANN (lib tldts).
 * Recusa IP (qualquer notação), localhost, .local, .internal, nomes sem ponto, credenciais na URL e > 253 caracteres.
 */
export function normalizeTarget(input: unknown): ValidTarget {
  if (typeof input !== 'string') invalid();
  const raw = input.trim();
  if (raw.length === 0 || raw.length > MAX_RAW_LENGTH) invalid();
  if (/[\s\u0000-\u001f\u007f]/.test(raw)) invalid();

  const scheme = SCHEME.exec(raw);
  if (scheme && !['http', 'https'].includes(scheme[1].toLowerCase())) invalid();

  let url: URL;
  try {
    url = new URL(scheme ? raw : `http://${raw}`);
  } catch {
    return invalid();
  }
  if (url.username || url.password) invalid();

  let hostname = url.hostname.toLowerCase();
  if (hostname.endsWith('.')) hostname = hostname.slice(0, -1);
  if (!hostname || hostname.length > MAX_HOSTNAME_LENGTH) invalid();
  // IPv6 literal ("[::1]") ou qualquer coisa com ':' não é domínio.
  if (hostname.startsWith('[') || hostname.includes(':')) invalid();

  const labels = hostname.split('.');
  if (labels.length < 2 || !labels.every((label) => LABEL.test(label))) invalid();

  const parsed = parse(hostname, { allowPrivateDomains: false });
  if (parsed.isIp) invalid();
  if (!parsed.isIcann || !parsed.publicSuffix || !parsed.domain) invalid();
  if (parsed.hostname !== hostname) invalid();

  const suffix = parsed.publicSuffix;
  const topLevel = labels[labels.length - 1];
  if (
    RESERVED_SUFFIXES.some((reserved) => suffix === reserved || suffix.endsWith(`.${reserved}`)) ||
    RESERVED_SUFFIXES.includes(topLevel)
  ) {
    invalid();
  }

  return { hostname, registrableDomain: parsed.domain };
}
