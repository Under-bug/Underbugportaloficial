import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createDeps } from '../../server-lib/tools/deps.js';
import { hashIp } from '../../server-lib/tools/limits.js';
import { createRedisStoreFromEnv, MemoryStore, RedisRestStore } from '../../server-lib/tools/store.js';
import { detectEnvironment } from '../../server-lib/tools/turnstile.js';

describe('MemoryStore', () => {
  it('conta dentro da janela e reinicia depois do TTL', async () => {
    let now = 1_000_000;
    const store = new MemoryStore(() => now);
    assert.deepEqual(await store.incr('k', 60), { count: 1, ttlSeconds: 60 });
    now += 10_000;
    assert.deepEqual(await store.incr('k', 60), { count: 2, ttlSeconds: 50 });
    now += 50_000;
    assert.deepEqual(await store.incr('k', 60), { count: 1, ttlSeconds: 60 });
  });

  it('get/set respeitam o TTL', async () => {
    let now = 0;
    const store = new MemoryStore(() => now);
    await store.set('c', 'valor', 600);
    assert.equal(await store.get('c'), 'valor');
    now += 599_000;
    assert.equal(await store.get('c'), 'valor');
    now += 2_000;
    assert.equal(await store.get('c'), null);
  });

  it('setIfAbsent reserva uma vez só (também em chamadas simultâneas), respeita TTL e del libera', async () => {
    let now = 0;
    const store = new MemoryStore(() => now);
    const results = await Promise.all(Array.from({ length: 20 }, () => store.setIfAbsent('lock', 'x', 60)));
    assert.equal(results.filter(Boolean).length, 1);
    assert.equal(await store.setIfAbsent('lock', 'y', 60), false);
    assert.equal(await store.get('lock'), 'x', 'quem perdeu a disputa não sobrescreve');
    await store.del('lock');
    assert.equal(await store.setIfAbsent('lock', 'z', 60), true);
    now += 61_000;
    assert.equal(await store.setIfAbsent('lock', 'w', 60), true, 'expirada, pode reservar de novo');
  });

  it('não cresce sem limite', async () => {
    const store = new MemoryStore(() => 0, 100);
    for (let i = 0; i < 500; i += 1) await store.set(`k${i}`, 'v', 600);
    let present = 0;
    for (let i = 0; i < 500; i += 1) if ((await store.get(`k${i}`)) !== null) present += 1;
    assert.ok(present <= 100);
  });
});

describe('RedisRestStore (REST, sem rede nos testes)', () => {
  function fakeRedis(replies: unknown[][]) {
    const calls: Array<{ url: string; auth: string | null; commands: unknown[][] }> = [];
    const fetchFn = async (url: string, init: RequestInit) => {
      calls.push({
        url,
        auth: new Headers(init.headers).get('authorization'),
        commands: JSON.parse(String(init.body)),
      });
      return new Response(JSON.stringify(replies[calls.length - 1] ?? []), { status: 200 });
    };
    return { calls, fetchFn };
  }

  it('incr usa INCR + EXPIRE NX + PTTL num único pipeline autenticado', async () => {
    const { calls, fetchFn } = fakeRedis([[{ result: 3 }, { result: 0 }, { result: 42_500 }]]);
    const store = new RedisRestStore('https://redis.exemplo.test/', 'token-de-teste', fetchFn);
    const result = await store.incr('rl:ip:m:abc', 60);
    assert.deepEqual(result, { count: 3, ttlSeconds: 43 });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://redis.exemplo.test/pipeline');
    assert.equal(calls[0].auth, 'Bearer token-de-teste');
    assert.deepEqual(calls[0].commands, [
      ['INCR', 'rl:ip:m:abc'],
      ['EXPIRE', 'rl:ip:m:abc', 60, 'NX'],
      ['PTTL', 'rl:ip:m:abc'],
    ]);
  });

  it('corrige chave sem TTL (PTTL < 0) para nunca ficar presa', async () => {
    const { calls, fetchFn } = fakeRedis([[{ result: 1 }, { result: 0 }, { result: -1 }], [{ result: 1 }]]);
    const store = new RedisRestStore('https://redis.exemplo.test', 't', fetchFn);
    assert.deepEqual(await store.incr('k', 60), { count: 1, ttlSeconds: 60 });
    assert.deepEqual(calls[1].commands, [['EXPIRE', 'k', 60]]);
  });

  it('get e set', async () => {
    const { calls, fetchFn } = fakeRedis([[{ result: '{"a":1}' }], [{ result: 'OK' }], [{ result: null }]]);
    const store = new RedisRestStore('https://redis.exemplo.test', 't', fetchFn);
    assert.equal(await store.get('c'), '{"a":1}');
    await store.set('c', 'v', 600);
    assert.deepEqual(calls[1].commands, [['SET', 'c', 'v', 'EX', 600]]);
    assert.equal(await store.get('vazio'), null);
  });

  it('setIfAbsent usa SET NX EX: OK = reservou, nulo = já existia; del usa DEL', async () => {
    const { calls, fetchFn } = fakeRedis([[{ result: 'OK' }], [{ result: null }], [{ result: 1 }]]);
    const store = new RedisRestStore('https://redis.exemplo.test', 't', fetchFn);
    assert.equal(await store.setIfAbsent('rv', 'v', 120), true);
    assert.equal(await store.setIfAbsent('rv', 'v', 120), false);
    await store.del('rv');
    assert.deepEqual(calls[0].commands, [['SET', 'rv', 'v', 'EX', 120, 'NX']]);
    assert.deepEqual(calls[2].commands, [['DEL', 'rv']]);
    const down = new RedisRestStore('https://r.test', 't', async () => new Response('x', { status: 500 }));
    await assert.rejects(down.setIfAbsent('rv', 'v', 120));
  });

  it('erro HTTP ou de comando lança (o limitador falha fechada)', async () => {
    const http500 = new RedisRestStore('https://r.test', 't', async () => new Response('x', { status: 500 }));
    await assert.rejects(http500.incr('k', 60));
    const cmdError = new RedisRestStore(
      'https://r.test',
      't',
      async () => new Response(JSON.stringify([{ error: 'ERR' }, { result: 0 }, { result: 1 }]), { status: 200 }),
    );
    await assert.rejects(cmdError.incr('k', 60));
  });
});

describe('seleção do adaptador por ambiente', () => {
  it('sem variáveis, não há Redis', () => {
    assert.equal(createRedisStoreFromEnv({}), null);
  });
  it('Upstash e KV da Vercel são aceitos', () => {
    assert.equal(createRedisStoreFromEnv({ UPSTASH_REDIS_REST_URL: 'https://a.test', UPSTASH_REDIS_REST_TOKEN: 't' })?.kind, 'redis');
    assert.equal(createRedisStoreFromEnv({ KV_REST_API_URL: 'https://a.test', KV_REST_API_TOKEN: 't' })?.kind, 'redis');
  });
  it('URL sem https ou sem token é ignorada', () => {
    assert.equal(createRedisStoreFromEnv({ UPSTASH_REDIS_REST_URL: 'http://a.test', UPSTASH_REDIS_REST_TOKEN: 't' }), null);
    assert.equal(createRedisStoreFromEnv({ UPSTASH_REDIS_REST_URL: 'https://a.test' }), null);
  });

  it('preview/dev sem Redis usam memória; produção sem Redis fica sem store (falha fechada)', () => {
    assert.equal(createDeps({ VERCEL_ENV: 'preview' }).store?.kind, 'memory');
    assert.equal(createDeps({}).store?.kind, 'memory');
    assert.equal(createDeps({ VERCEL_ENV: 'production' }).store, null);
    assert.equal(createDeps({ NODE_ENV: 'production' }).store, null);
  });
  it('produção com Redis usa Redis', () => {
    const env = { VERCEL_ENV: 'production', UPSTASH_REDIS_REST_URL: 'https://a.test', UPSTASH_REDIS_REST_TOKEN: 't' };
    assert.equal(createDeps(env).store?.kind, 'redis');
  });
  it('os runners reais são só os implementados e o Turnstile lê a variável de ambiente', () => {
    const deps = createDeps({ TURNSTILE_SECRET_KEY: 'x' });
    assert.equal(deps.turnstileSecret, 'x');
    assert.deepEqual(Object.keys(deps.runners).sort(), ['cert', 'domain', 'headers']);
    assert.equal(createDeps({}).turnstileSecret, undefined);
  });
});

describe('ambiente', () => {
  it('detecta produção, preview e desenvolvimento', () => {
    assert.equal(detectEnvironment({ VERCEL_ENV: 'production' }), 'production');
    assert.equal(detectEnvironment({ VERCEL_ENV: 'preview' }), 'preview');
    assert.equal(detectEnvironment({ NODE_ENV: 'production' }), 'production');
    assert.equal(detectEnvironment({}), 'development');
    assert.equal(detectEnvironment({ VERCEL_ENV: 'preview', NODE_ENV: 'production' }), 'preview');
  });
});

describe('hashIp', () => {
  it('não guarda o IP puro e muda com o sal', () => {
    const a = hashIp('203.0.113.7', 'sal1');
    assert.equal(a.includes('203.0.113.7'), false);
    assert.equal(a.length, 32);
    assert.notEqual(a, hashIp('203.0.113.7', 'sal2'));
    assert.equal(a, hashIp('203.0.113.7', 'sal1'));
  });
});
