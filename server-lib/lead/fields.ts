/**
 * Validação dos campos do pedido de relatório. Módulo puro: usado pelo servidor (autoridade) e pela tela (só conveniência).
 * Rigoroso de propósito: o texto vai para o CRM e para um e-mail, então nada de quebra de linha, marcação nem caractere de controle.
 */

export const LIMITS_FIELDS = { nameMin: 2, nameMax: 100, companyMax: 120, emailMax: 254, emailLocalMax: 64 } as const;

const NAME = /^[\p{L}\p{M}][\p{L}\p{M} '.\-]*$/u;
const COMPANY = /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} '.,&()/+\-]*$/u;
const EMAIL =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;

function clean(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (CONTROL.test(value)) return null;
  return value.normalize('NFC').replace(/\s+/g, ' ').trim();
}

export function validateName(value: unknown): string | null {
  const name = clean(value);
  if (!name || name.length < LIMITS_FIELDS.nameMin || name.length > LIMITS_FIELDS.nameMax || !NAME.test(name)) return null;
  return name;
}

/** Empresa é opcional: vazio/ausente = `undefined`; preenchido e inválido = null. */
export function validateCompany(value: unknown): string | undefined | null {
  if (value === undefined || value === null) return undefined;
  const company = clean(value);
  if (company === null) return null;
  if (company === '') return undefined;
  if (company.length > LIMITS_FIELDS.companyMax || !COMPANY.test(company)) return null;
  return company;
}

export function validateEmail(value: unknown): string | null {
  if (typeof value !== 'string' || CONTROL.test(value)) return null;
  const email = value.trim().toLowerCase();
  if (/\s/.test(email)) return null;
  if (email.length > LIMITS_FIELDS.emailMax || !EMAIL.test(email)) return null;
  const [local] = email.split('@');
  if (local.length > LIMITS_FIELDS.emailLocalMax || local.startsWith('.') || local.endsWith('.') || local.includes('..')) return null;
  return email;
}

/** "Maria da Silva" -> { first: 'Maria', last: 'da Silva' }. */
export function splitName(name: string): { first: string; last?: string } {
  const [first, ...rest] = name.split(' ');
  return rest.length > 0 ? { first, last: rest.join(' ') } : { first };
}
