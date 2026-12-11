/**
 * Armazenamento de contadores (limitador) e cache. Dois adaptadores:
 *  - Redis via REST (Upstash, ou o KV da Vercel, que expõe o mesmo protocolo), configurado por variáveis de ambiente;
 *  - memória do processo, só para desenvolvimento e preview.
 *
 * ATENÇÃO: na Vercel cada instância serverless tem a sua própria memória. O fallback em memória NÃO é global:
 * os limites e o cache valem por instância e zeram a cada cold start. Em produção, use o Redis.
 */

export interface CounterResult {
  count: number;
  ttlSeconds: number;
}

export interface Store {
  readonly kind: 'memory' | 'redis';
  /** Incrementa um contador de janela fixa. A janela começa no primeiro incremento e dura ttlSeconds. */
  incr(key: string, ttlSeconds: number): Promise<CounterResult>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  /** Grava só se a chave não existir (atômico: SET NX EX). true = esta chamada reservou a chave. */
  setIfAbsent(key: string, value: string, ttlSeconds: number): Promise<boolean>;
  /** Remove a chave (liberar uma reserva). */
  del(key: string): Promise<void>;
}

interface MemoryEntry {
  value: string;
  count: number;
  expiresAt: number;
}

export class MemoryStore implements Store {
  readonly kind = 'memory' as const;
  private entries = new Map<string, MemoryEntry>();

  constructor(
    private now: () => number = Date.now,
    private maxEntries = 10_000,
  ) {}

  private live(key: string): MemoryEntry | undefined {
    const entry = this.entries.get(key);
    if (entry && entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry;
  }

  private evict(): void {
    if (this.entries.size <= this.maxEntries) return;
    const now = this.now();
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(key);
    }
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  async incr(key: string, ttlSeconds: number): Promise<CounterResult> {
    let entry = this.live(key);
    if (!entry) {
      entry = { value: '', count: 0, expiresAt: this.now() + ttlSeconds * 1000 };
      this.entries.set(key, entry);
      this.evict();
    }
    entry.count += 1;
    return { count: entry.count, ttlSeconds: Math.max(1, Math.ceil((entry.expiresAt - this.now()) / 1000)) };
  }

  async get(key: string): Promise<string | null> {
    return this.live(key)?.value ?? null;
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    this.entries.set(key, { value, count: 0, expiresAt: this.now() + ttlSeconds * 1000 });
    this.evict();
  }

  async setIfAbsent(key: string, value: string, ttlSeconds: number): Promise<boolean> {
    // Sem await entre a checagem e a gravação: atômico no processo.
    if (this.live(key)) return false;
    this.entries.set(key, { value, count: 0, expiresAt: this.now() + ttlSeconds * 1000 });
    this.evict();
    return true;
  }

  async del(key: string): Promise<void> {
    this.entries.delete(key);
  }
}

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

interface RedisReply {
  result?: unknown;
  error?: string;
}

/** Redis via REST (formato Upstash). Usa só fetch; nenhuma dependência nova. */
export class RedisRestStore implements Store {
  readonly kind = 'redis' as const;

  constructor(
    private url: string,
    private token: string,
    private fetchFn: FetchLike = fetch,
  ) {}

  private async pipeline(commands: Array<Array<string | number>>): Promise<RedisReply[]> {
    const response = await this.fetchFn(`${this.url.replace(/\/+$/, '')}/pipeline`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(commands),
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) throw new Error(`redis http ${response.status}`);
    const replies = (await response.json()) as RedisReply[];
    if (!Array.isArray(replies) || replies.length !== commands.length) throw new Error('redis reply shape');
    const failed = replies.find((reply) => reply.error);
    if (failed) throw new Error(`redis error: ${failed.error}`);
    return replies;
  }

  async incr(key: string, ttlSeconds: number): Promise<CounterResult> {
    // EXPIRE ... NX só define o TTL na primeira vez (Redis 7+): a janela não é renovada a cada pedido.
    const [incr, , pttl] = await this.pipeline([
      ['INCR', key],
      ['EXPIRE', key, ttlSeconds, 'NX'],
      ['PTTL', key],
    ]);
    const count = Number(incr.result);
    let remainingMs = Number(pttl.result);
    if (!Number.isFinite(count)) throw new Error('redis incr result');
    if (!Number.isFinite(remainingMs) || remainingMs < 0) {
      // Chave sem TTL (por exemplo, falha entre INCR e EXPIRE antes): corrige agora para nunca ficar presa.
      await this.pipeline([['EXPIRE', key, ttlSeconds]]);
      remainingMs = ttlSeconds * 1000;
    }
    return { count, ttlSeconds: Math.max(1, Math.ceil(remainingMs / 1000)) };
  }

  async get(key: string): Promise<string | null> {
    const [reply] = await this.pipeline([['GET', key]]);
    return typeof reply.result === 'string' ? reply.result : null;
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    await this.pipeline([['SET', key, value, 'EX', ttlSeconds]]);
  }

  async setIfAbsent(key: string, value: string, ttlSeconds: number): Promise<boolean> {
    const [reply] = await this.pipeline([['SET', key, value, 'EX', ttlSeconds, 'NX']]);
    return reply.result === 'OK'; // null = a chave já existia
  }

  async del(key: string): Promise<void> {
    await this.pipeline([['DEL', key]]);
  }
}

/**
 * Escolhe o adaptador pelas variáveis de ambiente. Redis só com URL (https) e token; senão, null.
 * Quem chama decide o que fazer sem Redis (memória em preview/dev; falha fechada em produção).
 */
export function createRedisStoreFromEnv(env: NodeJS.ProcessEnv, fetchFn?: FetchLike): RedisRestStore | null {
  const url = env.UPSTASH_REDIS_REST_URL || env.KV_REST_API_URL;
  const token = env.UPSTASH_REDIS_REST_TOKEN || env.KV_REST_API_TOKEN;
  if (!url || !token || !url.startsWith('https://')) return null;
  return new RedisRestStore(url, token, fetchFn);
}
