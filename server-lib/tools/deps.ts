import type { PipelineDeps } from './pipeline.js';
import { createSafeFetch, nodeResolver } from './safe-fetch.js';
import { createRedisStoreFromEnv, MemoryStore, type Store } from './store.js';
import { nodeTransport } from './transport.js';
import { detectEnvironment } from './turnstile.js';
import { RUNNERS } from './runners.js';

/**
 * Monta as dependências reais a partir do ambiente.
 *  - Armazenamento: Redis REST se configurado; senão memória (NÃO global na Vercel) em preview/dev;
 *    em produção sem Redis, store = null e a API falha fechada (503).
 *  - Turnstile: TURNSTILE_SECRET_KEY. Sem ela, desligado em preview/dev e falha fechada em produção.
 */
export function createDeps(env: NodeJS.ProcessEnv = process.env, overrides: Partial<PipelineDeps> = {}): PipelineDeps {
  const environment = detectEnvironment(env);
  const redis = createRedisStoreFromEnv(env);
  let store: Store | null = redis;
  if (!store && environment !== 'production') store = new MemoryStore();

  return {
    runners: RUNNERS,
    store,
    resolve: nodeResolver,
    safeFetch: createSafeFetch({ resolve: nodeResolver, transport: nodeTransport }),
    fetchFn: (input, init) => fetch(input, init),
    turnstileSecret: env.TURNSTILE_SECRET_KEY || undefined,
    environment,
    ipSalt: env.RATE_LIMIT_SALT || '',
    now: () => new Date(),
    totalTimeoutMs: 12_000,
    ...overrides,
  };
}

let shared: PipelineDeps | undefined;

/** Instância única por processo/instância serverless (o MemoryStore precisa persistir entre pedidos). */
export function getDeps(): PipelineDeps {
  shared ??= createDeps();
  return shared;
}
