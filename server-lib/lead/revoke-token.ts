import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Prova de controle do e-mail para revogar a autorização: o link vai SÓ no e-mail do relatório.
 * Token = `<expira em s>.<nonce>.<hmac>`; o HMAC cobre e-mail + validade + nonce, então o token só vale para o e-mail
 * que recebeu o relatório (o e-mail não aparece na URL: a pessoa o digita ao confirmar). Uso único (o nonce é
 * marcado como usado no armazenamento) e expira.
 */

export const REVOKE_TOKEN_TTL_SECONDS = 30 * 24 * 3600;

const FORMAT = /^(\d{10})\.([0-9a-f]{32})\.([0-9a-f]{64})$/;

function sign(secret: string, email: string, exp: string, nonce: string): string {
  return createHmac('sha256', secret).update(`revoke|${email}|${exp}|${nonce}`).digest('hex');
}

export function createRevokeToken(secret: string, email: string, nowMs: number, nonce = randomBytes(16).toString('hex')): string {
  const exp = String(Math.floor(nowMs / 1000) + REVOKE_TOKEN_TTL_SECONDS);
  return `${exp}.${nonce}.${sign(secret, email, exp, nonce)}`;
}

export interface VerifiedRevokeToken {
  nonce: string;
  /** Segundos até expirar (mínimo 1), para o marcador de uso. */
  ttlSeconds: number;
}

/** null = inválido, de outro e-mail, adulterado ou expirado (sem distinguir o motivo). */
export function verifyRevokeToken(secret: string, email: string, token: unknown, nowMs: number): VerifiedRevokeToken | null {
  if (typeof token !== 'string' || token.length > 120) return null;
  const match = FORMAT.exec(token);
  if (!match) return null;
  const [, exp, nonce, signature] = match;
  const expected = Buffer.from(sign(secret, email, exp, nonce), 'hex');
  const given = Buffer.from(signature, 'hex');
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  const remaining = Number(exp) - Math.floor(nowMs / 1000);
  if (remaining <= 0) return null;
  return { nonce, ttlSeconds: remaining };
}
