import { ToolError } from './types.js';

export type Environment = 'production' | 'preview' | 'development';

/** Vercel informa VERCEL_ENV. Fora da Vercel, NODE_ENV=production conta como produção. */
export function detectEnvironment(env: NodeJS.ProcessEnv): Environment {
  const vercel = env.VERCEL_ENV;
  if (vercel === 'production' || vercel === 'preview' || vercel === 'development') return vercel;
  return env.NODE_ENV === 'production' ? 'production' : 'development';
}

const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

export interface TurnstileOptions {
  /** TURNSTILE_SECRET_KEY. Nunca versionar. */
  secret: string | undefined;
  environment: Environment;
  token: unknown;
  remoteIp: string;
  fetchFn: (input: string, init: RequestInit) => Promise<Response>;
}

/**
 * Verifica o token do Cloudflare Turnstile.
 *  - Com TURNSTILE_SECRET_KEY: o token é obrigatório e validado no siteverify (erro de rede = falha fechada).
 *  - Sem a chave: em preview/desenvolvimento a verificação fica desligada; em PRODUÇÃO falha fechada (503).
 */
export async function verifyTurnstile(options: TurnstileOptions): Promise<void> {
  const { secret, environment, token, remoteIp, fetchFn } = options;
  if (!secret) {
    if (environment === 'production') throw new ToolError('captcha_unavailable');
    return;
  }
  if (typeof token !== 'string' || token.length === 0 || token.length > 2048) {
    throw new ToolError('captcha_required');
  }

  let payload: { success?: boolean };
  try {
    const form = new URLSearchParams({ secret, response: token });
    if (remoteIp && remoteIp !== 'unknown') form.set('remoteip', remoteIp);
    const response = await fetchFn(SITEVERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error(`siteverify http ${response.status}`);
    payload = (await response.json()) as { success?: boolean };
  } catch {
    throw new ToolError('captcha_unavailable');
  }
  if (payload?.success !== true) throw new ToolError('captcha_failed');
}
