import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import {
  createSafeFetch,
  type Resolver,
  type Transport,
  type TransportRequest,
} from '../../server-lib/tools/safe-fetch.js';
import { nodeTransport } from '../../server-lib/tools/transport.js';
import { ToolError } from '../../server-lib/tools/types.js';
import { errorOf, FAKE_OUTPUT, makeDeps, post, PUBLIC_IP, type Clock } from './helpers.js';

const abortError = () => Object.assign(new Error('aborted'), { code: 'ABORT_ERR' });

function table(hosts: Record<string, string[]>) {
  const calls: string[] = [];
  const resolve: Resolver = async (hostname) => {
    calls.push(hostname);
    return hosts[hostname] ?? [];
  };
  return { resolve, calls };
}

/** Transporte que só termina quando o sinal aborta (como uma conexão pendurada). */
function hangingTransport() {
  const requests: TransportRequest[] = [];
  let abortedSeen = false;
  const transport: Transport = (request) =>
    new Promise((_resolve, reject) => {
      requests.push(request);
      request.signal?.addEventListener('abort', () => {
        abortedSeen = true;
        reject(abortError());
      });
    });
  return { transport, requests, wasAborted: () => abortedSeen };
}

async function assertTimeout(promise: Promise<unknown>) {
  await assert.rejects(promise, (error: unknown) => error instanceof ToolError && error.code === 'target_timeout');
}

// timeout nas suítes: se uma regressão deixar o transporte pendurado, o teste FALHA em vez de travar o CI.
describe('safeFetch: cancelamento pelo prazo total', { timeout: 5000 }, () => {
  it('sinal já abortado: nem DNS nem conexão', async () => {
    const { resolve, calls } = table({ 'a.com.br': [PUBLIC_IP] });
    const { transport, requests } = hangingTransport();
    const controller = new AbortController();
    controller.abort();
    await assertTimeout(createSafeFetch({ resolve, transport })('https://a.com.br/', { signal: controller.signal }));
    assert.equal(calls.length, 0);
    assert.equal(requests.length, 0);
  });

  it('o sinal chega ao transporte e abortar derruba a requisição em curso', async () => {
    const { resolve } = table({ 'a.com.br': [PUBLIC_IP] });
    const hanging = hangingTransport();
    const controller = new AbortController();
    const pending = createSafeFetch({ resolve, transport: hanging.transport })('https://a.com.br/', {
      signal: controller.signal,
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(hanging.requests.length, 1);
    assert.equal(hanging.requests[0].signal, controller.signal);
    assert.equal(hanging.wasAborted(), false);
    controller.abort();
    await assertTimeout(pending);
    assert.equal(hanging.wasAborted(), true);
  });

  it('abortado durante o primeiro salto: não segue o redirect nem consulta DNS de novo', async () => {
    const { resolve, calls } = table({ 'a.com.br': [PUBLIC_IP], 'b.com.br': ['8.8.8.8'] });
    const controller = new AbortController();
    const requests: TransportRequest[] = [];
    const transport: Transport = async (request) => {
      requests.push(request);
      controller.abort(); // o prazo estoura enquanto o primeiro salto responde com redirect
      return { status: 302, headers: { location: 'https://b.com.br/' }, body: new Uint8Array(), truncated: false };
    };
    await assertTimeout(createSafeFetch({ resolve, transport })('https://a.com.br/', { signal: controller.signal }));
    assert.deepEqual(calls, ['a.com.br']);
    assert.equal(requests.length, 1);
  });

  it('abortado durante a resolução de DNS (não cancelável): não conecta depois', async () => {
    const controller = new AbortController();
    const calls: string[] = [];
    const resolve: Resolver = async (hostname) => {
      calls.push(hostname);
      controller.abort(); // o prazo estoura enquanto o lookup roda
      return [PUBLIC_IP];
    };
    const { transport, requests } = hangingTransport();
    await assertTimeout(createSafeFetch({ resolve, transport })('https://a.com.br/', { signal: controller.signal }));
    assert.deepEqual(calls, ['a.com.br']);
    assert.equal(requests.length, 0, 'nenhuma conexão depois do prazo');
  });

  it('abortado durante o DNS do redirect: não conecta ao destino do redirect', async () => {
    const controller = new AbortController();
    const calls: string[] = [];
    const resolve: Resolver = async (hostname) => {
      calls.push(hostname);
      if (hostname === 'b.com.br') controller.abort();
      return [hostname === 'a.com.br' ? PUBLIC_IP : '8.8.8.8'];
    };
    const requests: TransportRequest[] = [];
    const transport: Transport = async (request) => {
      requests.push(request);
      return { status: 302, headers: { location: 'https://b.com.br/' }, body: new Uint8Array(), truncated: false };
    };
    await assertTimeout(createSafeFetch({ resolve, transport })('https://a.com.br/', { signal: controller.signal }));
    assert.deepEqual(calls, ['a.com.br', 'b.com.br']);
    assert.equal(requests.length, 1);
  });

  it('falha no primeiro IP com o prazo estourado: não tenta o segundo IP', async () => {
    const { resolve } = table({ 'dois.com.br': [PUBLIC_IP, '8.8.8.8'] });
    const controller = new AbortController();
    const requests: TransportRequest[] = [];
    const transport: Transport = async (request) => {
      requests.push(request);
      controller.abort();
      throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
    };
    await assertTimeout(createSafeFetch({ resolve, transport })('https://dois.com.br/', { signal: controller.signal }));
    assert.equal(requests.length, 1);
  });
});

describe('pipeline: prazo total aborta o transporte e não deixa trabalho para trás', { timeout: 5000 }, () => {
  const clock = (): Clock => ({ ms: Date.parse('2026-12-01T12:00:00Z') });

  it('504 + transporte abortado + nenhum redirect/consulta depois do timeout', async () => {
    const dnsCalls: string[] = [];
    const resolve: Resolver = async (hostname) => {
      dnsCalls.push(hostname);
      return [hostname === 'exemplo.com.br' || hostname === 'outro.com.br' ? PUBLIC_IP : '8.8.8.8'];
    };
    const requests: TransportRequest[] = [];
    let transportAborted: () => void;
    const aborted = new Promise<void>((r) => (transportAborted = r));
    const transport: Transport = (request) =>
      new Promise((_resolve, reject) => {
        requests.push(request);
        request.signal?.addEventListener('abort', () => {
          transportAborted();
          reject(abortError());
        });
      });
    const safeFetch = createSafeFetch({ resolve, transport });

    let runnerSettled: Promise<unknown> | undefined;
    const { deps } = makeDeps(clock(), {
      resolve,
      safeFetch,
      totalTimeoutMs: 30,
      runners: {
        domain: (context) => {
          // runner que continuaria fazendo requisições em sequência se ninguém o parasse
          runnerSettled = (async () => {
            await context.fetch('https://exemplo.com.br/');
            await context.fetch('https://outro.com.br/');
            return FAKE_OUTPUT;
          })().catch(() => undefined);
          return runnerSettled as Promise<typeof FAKE_OUTPUT>;
        },
      },
    });

    const response = await post(deps, { target: 'exemplo.com.br' });
    assert.equal(response.status, 504);
    assert.equal(errorOf(response).code, 'target_timeout');

    // O transporte precisa receber o aborto (falha em 1 s em vez de travar a suíte, se o aborto não vier).
    await Promise.race([
      aborted,
      new Promise((_, reject) => setTimeout(() => reject(new Error('transporte não foi abortado')), 1000)),
    ]);
    await runnerSettled; // e o runner terminou, em vez de seguir para o próximo fetch
    assert.equal(requests.length, 1, 'nenhuma nova conexão depois do timeout');
    assert.equal(requests[0].signal?.aborted, true);
    assert.deepEqual(dnsCalls, ['exemplo.com.br', 'exemplo.com.br'], 'uma consulta do pipeline e uma do fetch; nenhuma depois');
  });

  it('o sinal do runner é abortado no timeout e continua ativo antes dele', async () => {
    let captured: AbortSignal | undefined;
    let abortedBeforeTimeout: boolean | undefined;
    const { deps } = makeDeps(clock(), {
      totalTimeoutMs: 30,
      runners: {
        domain: (context) => {
          captured = context.signal;
          abortedBeforeTimeout = context.signal.aborted;
          return new Promise(() => {});
        },
      },
    });
    const response = await post(deps, { target: 'exemplo.com.br' });
    assert.equal(response.status, 504);
    assert.equal(abortedBeforeTimeout, false);
    assert.equal(captured?.aborted, true);
  });

  /** Resolver controlado à mão: fica pendente até o teste liberar, como um DNS lento. */
  function pendingResolver() {
    let release!: (ips: string[]) => void;
    let fail!: (error: Error) => void;
    const calls: string[] = [];
    const resolve: Resolver = (hostname) =>
      new Promise<string[]>((res, rej) => {
        calls.push(hostname);
        release = res;
        fail = rej;
      });
    return { resolve, calls, release: (ips: string[]) => release(ips), fail: (error: Error) => fail(error) };
  }

  it('DNS inicial lento: 504 dentro do prazo, e se o DNS terminar tarde o runner e a conexão nunca começam', async () => {
    const dns = pendingResolver();
    const transportCalls: TransportRequest[] = [];
    const transport: Transport = async (request) => {
      transportCalls.push(request);
      return { status: 200, headers: {}, body: new Uint8Array(), truncated: false };
    };
    const { deps, counters } = makeDeps(clock(), {
      resolve: dns.resolve,
      safeFetch: createSafeFetch({ resolve: dns.resolve, transport }),
      totalTimeoutMs: 40,
    });

    const started = Date.now();
    const response = await post(deps, { target: 'exemplo.com.br' });
    const elapsed = Date.now() - started;

    assert.equal(response.status, 504);
    assert.equal(errorOf(response).code, 'target_timeout');
    assert.ok(elapsed < 1000, `respondeu em ${elapsed} ms, perto do prazo de 40 ms e sem esperar o DNS`);
    assert.deepEqual(dns.calls, ['exemplo.com.br'], 'o DNS ainda está pendente quando o 504 sai');

    // O DNS termina tarde, com IP público. Nada pode ser iniciado a partir daí.
    dns.release([PUBLIC_IP]);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(counters.runner, 0, 'runner nunca iniciado');
    assert.equal(transportCalls.length, 0, 'nenhuma conexão');
    assert.deepEqual(dns.calls, ['exemplo.com.br'], 'nenhuma consulta nova');
  });

  it('DNS que falha tarde (depois do 504) não vira erro não tratado nem muda a resposta', async () => {
    const dns = pendingResolver();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const { deps, counters } = makeDeps(clock(), { resolve: dns.resolve, totalTimeoutMs: 30 });
      const response = await post(deps, { target: 'exemplo.com.br' });
      assert.equal(response.status, 504);
      dns.fail(Object.assign(new Error('nxdomain tardio'), { code: 'ENOTFOUND' }));
      await new Promise((r) => setTimeout(r, 30));
      assert.deepEqual(unhandled, []);
      assert.equal(counters.runner, 0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('o DNS divide o prazo com o runner: lookup de 25 ms + runner longo estoura junto, em um único 504', async () => {
    const { deps, counters } = makeDeps(clock(), {
      resolve: () => new Promise((r) => setTimeout(() => r([PUBLIC_IP]), 25)),
      totalTimeoutMs: 60,
      runners: {
        domain: (context) =>
          new Promise((_resolve, reject) => {
            context.signal.addEventListener('abort', () => reject(abortError()));
            counters.runner += 1;
          }),
      },
    });
    const started = Date.now();
    const response = await post(deps, { target: 'exemplo.com.br' });
    assert.equal(response.status, 504);
    assert.equal(counters.runner, 1, 'o runner começou (DNS terminou dentro do prazo) e foi abortado');
    assert.ok(Date.now() - started < 1000);
  });

  it('404 e 422 do DNS continuam imediatos, sem esperar o prazo', async () => {
    const notFound = makeDeps(clock(), {
      totalTimeoutMs: 5000,
      resolve: async () => {
        throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' });
      },
    });
    const started = Date.now();
    const r404 = await post(notFound.deps, { target: 'nao-existe.com.br' });
    assert.equal(r404.status, 404);
    assert.equal(errorOf(r404).code, 'domain_not_found');

    const internal = makeDeps(clock(), { totalTimeoutMs: 5000, resolve: async () => ['10.0.0.1'] });
    const r422 = await post(internal.deps, { target: 'interno.com.br' });
    assert.equal(r422.status, 422);
    assert.equal(errorOf(r422).code, 'private_target');

    assert.ok(Date.now() - started < 1000, 'nenhum dos dois esperou o prazo de 5 s');
    assert.equal(notFound.counters.runner + internal.counters.runner, 0);
  });

  it('pedido que termina a tempo não aborta nada', async () => {
    let captured: AbortSignal | undefined;
    const { deps } = makeDeps(clock(), {
      runners: {
        domain: async (context) => {
          captured = context.signal;
          return FAKE_OUTPUT;
        },
      },
    });
    assert.equal((await post(deps, { target: 'exemplo.com.br' })).status, 200);
    assert.equal(captured?.aborted, false);
  });
});

describe('nodeTransport: aborto real (servidor local, sem rede externa)', () => {
  let server: http.Server;
  let port: number;
  let hits = 0;

  before(async () => {
    server = http.createServer(() => {
      hits += 1; // nunca responde
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  after(() => {
    server.closeAllConnections();
    server.close();
  });

  const request = (signal: AbortSignal, timeoutMs = 10_000) => ({
    url: new URL(`http://alvo.example.test:${port}/trava`),
    ip: '127.0.0.1',
    family: 4 as const,
    method: 'GET' as const,
    headers: {},
    timeoutMs,
    maxBytes: 1024,
    signal,
  });

  it('abortar derruba a conexão pendurada de imediato, sem esperar o timeout próprio', async () => {
    const controller = new AbortController();
    const started = Date.now();
    const pending = nodeTransport(request(controller.signal));
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(pending, (error: unknown) => (error as { code?: string }).code === 'ABORT_ERR');
    assert.ok(Date.now() - started < 2000, 'rejeitou bem antes dos 10 s do timeout próprio');
  });

  it('sinal já abortado: rejeita sem abrir conexão', async () => {
    const before = hits;
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(nodeTransport(request(controller.signal)), (error: unknown) => (error as { code?: string }).code === 'ABORT_ERR');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(hits, before);
  });
});
