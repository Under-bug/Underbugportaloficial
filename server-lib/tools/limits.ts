import { createHash } from 'node:crypto';
import type { Store } from './store.js';
import { ToolError } from './types.js';

/** Limites da especificação ("Parte 2 — Ferramentas: fluxo comum, segurança e limites"). */
export const LIMITS = {
  ipPerMinute: 10,
  ipPerDay: 100,
  domainPerHour: 30,
  cacheTtlSeconds: 10 * 60,
} as const;

/** Não guardamos o IP puro: só um hash (com sal opcional em RATE_LIMIT_SALT). */
export function hashIp(ip: string, salt: string): string {
  return createHash('sha256').update(`${salt}|${ip}`).digest('hex').slice(0, 32);
}

async function guarded<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch {
    // Sem contador confiável não há limite: falha fechada.
    throw new ToolError('service_unavailable');
  }
}

/**
 * 10 pedidos/minuto e 100/dia por IP (janelas fixas). Todo pedido conta no minuto;
 * só pedidos que passaram no minuto contam no dia.
 */
export async function enforceIpLimits(store: Store, ipHash: string): Promise<void> {
  const minute = await guarded(() => store.incr(`rl:ip:m:${ipHash}`, 60));
  if (minute.count > LIMITS.ipPerMinute) throw new ToolError('rate_limited_ip', minute.ttlSeconds);
  const day = await guarded(() => store.incr(`rl:ip:d:${ipHash}`, 86_400));
  if (day.count > LIMITS.ipPerDay) throw new ToolError('rate_limited_ip', day.ttlSeconds);
}

/** 30 testes/hora por domínio registrável, somando todos os visitantes. Quem chama decide se há cache para mostrar. */
export async function enforceDomainLimit(store: Store, registrableDomain: string): Promise<void> {
  const hour = await guarded(() => store.incr(`rl:dom:h:${registrableDomain}`, 3600));
  if (hour.count > LIMITS.domainPerHour) throw new ToolError('rate_limited_domain', hour.ttlSeconds);
}
