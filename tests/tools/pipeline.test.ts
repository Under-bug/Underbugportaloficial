import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LIMITS } from '../../server-lib/tools/limits.js';
import type { Store } from '../../server-lib/tools/store.js';
import { errorOf, FAKE_OUTPUT, makeDeps, post, PUBLIC_IP, resultOf, type Clock } from './helpers.js';

const T0 = Date.parse('2026-12-01T12:00:00Z');
const clock = (): Clock => ({ ms: T0 });

describe('aceite: alvos inválidos e DNS', () => {
  it('domínio inexistente: 404 domain_not_found, runner não roda', async () => {
    const { deps, counters } = makeDeps(clock(), {
      resolve: async () => {
        throw Object.assign(new Error('nxdomain'), { code: 'ENOTFOUND' });
      },
    });
    const response = await post(deps, { target: 'nao-existe-mesmo.com.br' });
    assert.equal(response.status, 404);
    assert.equal(errorOf(response).code, 'domain_not_found');
    assert.equal(errorOf(response).message, 'Não encontramos esse domínio no DNS. Confira se está escrito certo.');
    assert.equal(counters.runner, 0);
  });

  for (const target of ['localhost', 'http://localhost:3000/', '127.0.0.1', '10.0.0.1', '192.168.0.1', '169.254.169.254', '[::1]']) {
    it(`${target}: 400 invalid_target, sem consultar DNS nem rodar o runner`, async () => {
      const { deps, counters } = makeDeps(clock());
      const response = await post(deps, { target });
      assert.equal(response.status, 400);
      assert.equal(errorOf(response).code, 'invalid_target');
      assert.equal(errorOf(response).message, 'Digite um domínio público, como suaempresa.com.br.');
      assert.equal(counters.resolve, 0);
      assert.equal(counters.runner, 0);
    });
  }

  it('alvo cujo DNS resolve para 10.0.0.1: 422 private_target, runner não roda', async () => {
    const { deps, counters } = makeDeps(clock(), { resolve: async () => ['10.0.0.1'] });
    const response = await post(deps, { target: 'parece-publico.com.br' });
    assert.equal(response.status, 422);
    assert.equal(errorOf(response).code, 'private_target');
    assert.equal(errorOf(response).message, 'Esse domínio aponta para uma rede interna e não pode ser testado daqui.');
    assert.equal(counters.runner, 0);
  });

  it('alvo que resolve para IP público passa e o runner roda', async () => {
    const { deps, counters } = makeDeps(clock());
    const response = await post(deps, { target: 'https://Exemplo.com.br/qualquer/caminho' });
    assert.equal(response.status, 200);
    assert.equal(resultOf(response).target, 'exemplo.com.br');
    assert.equal(counters.runner, 1);
  });
});

describe('aceite: limitador', () => {
  it('10 pedidos por minuto passam; o 11º recebe 429 com Retry-After', async () => {
    const { deps } = makeDeps(clock());
    for (let i = 1; i <= LIMITS.ipPerMinute; i += 1) {
      const response = await post(deps, { target: `site${i}.com.br` });
      assert.equal(response.status, 200, `pedido ${i}`);
    }
    const eleventh = await post(deps, { target: 'site11.com.br' });
    assert.equal(eleventh.status, 429);
    assert.equal(errorOf(eleventh).code, 'rate_limited_ip');
    assert.ok(Number(eleventh.headers['Retry-After']) >= 1 && Number(eleventh.headers['Retry-After']) <= 60);
    assert.equal(errorOf(eleventh).retryAfterSeconds, Number(eleventh.headers['Retry-After']));
  });

  it('o limite é por IP: outro IP continua passando', async () => {
    const { deps } = makeDeps(clock());
    for (let i = 0; i < 11; i += 1) await post(deps, { target: `site${i}.com.br` }, { ip: '198.51.100.1' });
    const other = await post(deps, { target: 'site0.com.br' }, { ip: '198.51.100.2' });
    assert.equal(other.status, 200);
  });

  it('depois de 60 s a janela do minuto reabre', async () => {
    const c = clock();
    const { deps } = makeDeps(c);
    for (let i = 0; i < 11; i += 1) await post(deps, { target: `site${i}.com.br` });
    c.ms += 61_000;
    assert.equal((await post(deps, { target: 'site99.com.br' })).status, 200);
  });

  it('pedido bloqueado por limite não roda DNS nem runner', async () => {
    const { deps, counters } = makeDeps(clock());
    for (let i = 0; i < 10; i += 1) await post(deps, { target: `site${i}.com.br` });
    const before = { ...counters };
    await post(deps, { target: 'outro.com.br' });
    assert.deepEqual(counters, before);
  });

  it('100 por dia: o 101º é 429 mesmo respeitando o limite por minuto', async () => {
    const c = clock();
    const { deps } = makeDeps(c);
    for (let window = 0; window < 10; window += 1) {
      for (let i = 0; i < 10; i += 1) {
        const response = await post(deps, { target: `s${window}x${i}.com.br` });
        assert.equal(response.status, 200, `janela ${window}, pedido ${i}`);
      }
      c.ms += 61_000;
    }
    const over = await post(deps, { target: 'estourou.com.br' });
    assert.equal(over.status, 429);
    assert.equal(errorOf(over).code, 'rate_limited_ip');
    assert.ok(Number(over.headers['Retry-After']) > 60, 'Retry-After do limite diário passa de 1 minuto');
  });

  it('30 testes por hora por domínio (somando visitantes e subdomínios); o 31º é 429', async () => {
    const { deps } = makeDeps(clock());
    for (let i = 1; i <= LIMITS.domainPerHour; i += 1) {
      const response = await post(deps, { target: `h${i}.empresa-alvo.com.br` }, { ip: `203.0.113.${i}` });
      assert.equal(response.status, 200, `teste ${i}`);
    }
    const over = await post(deps, { target: 'h31.empresa-alvo.com.br' }, { ip: '203.0.113.200' });
    assert.equal(over.status, 429);
    assert.equal(errorOf(over).code, 'rate_limited_domain');
    assert.ok(Number(over.headers['Retry-After']) > 0);
  });

  it('estourado o limite do domínio, alvo já em cache ainda mostra o resultado em cache', async () => {
    const { deps } = makeDeps(clock());
    const first = await post(deps, { target: 'h1.empresa-alvo.com.br' }, { ip: '203.0.113.1' });
    assert.equal(first.status, 200);
    for (let i = 2; i <= LIMITS.domainPerHour; i += 1) {
      await post(deps, { target: `h${i}.empresa-alvo.com.br` }, { ip: `203.0.113.${i}` });
    }
    const again = await post(deps, { target: 'h1.empresa-alvo.com.br' }, { ip: '203.0.113.201' });
    assert.equal(again.status, 200);
    assert.equal(resultOf(again).cached, true);
  });
});

describe('cache', () => {
  it('segunda consulta do mesmo domínio/ferramenta vem do cache, com o checkedAt original', async () => {
    const c = clock();
    const { deps, counters } = makeDeps(c);
    const first = await post(deps, { target: 'cache.com.br' });
    c.ms += 5 * 60_000;
    const second = await post(deps, { target: 'https://cache.com.br/outra-pagina' });
    assert.equal(resultOf(first).cached, false);
    assert.equal(resultOf(second).cached, true);
    assert.equal(resultOf(second).checkedAt, resultOf(first).checkedAt);
    assert.equal(counters.runner, 1);
  });

  it('cache expira em 10 minutos', async () => {
    const c = clock();
    const { deps, counters } = makeDeps(c);
    await post(deps, { target: 'cache.com.br' });
    c.ms += LIMITS.cacheTtlSeconds * 1000 + 1000;
    const again = await post(deps, { target: 'cache.com.br' });
    assert.equal(resultOf(again).cached, false);
    assert.equal(counters.runner, 2);
  });

  it('cache é por ferramenta', async () => {
    const { deps, counters } = makeDeps(clock());
    await post(deps, { target: 'cache.com.br' }, { tool: 'domain' });
    const other = await post(deps, { target: 'cache.com.br' }, { tool: 'headers' });
    assert.equal(resultOf(other).cached, false);
    assert.equal(counters.runner, 2);
  });

  it('erros nunca vão para o cache', async () => {
    let attempt = 0;
    const { deps, counters } = makeDeps(clock(), {
      resolve: async () => {
        attempt += 1;
        if (attempt === 1) throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' });
        return [PUBLIC_IP];
      },
    });
    assert.equal((await post(deps, { target: 'volta.com.br' })).status, 404);
    assert.equal((await post(deps, { target: 'volta.com.br' })).status, 200);
    assert.equal(counters.runner, 1);
  });
});

describe('Turnstile', () => {
  it('produção sem TURNSTILE_SECRET_KEY falha fechada (503), sem rodar o runner', async () => {
    const { deps, counters } = makeDeps(clock(), { environment: 'production', turnstileSecret: undefined });
    const response = await post(deps, { target: 'exemplo.com.br' });
    assert.equal(response.status, 503);
    assert.equal(errorOf(response).code, 'captcha_unavailable');
    assert.equal(counters.runner, 0);
  });

  it('preview sem chave deixa passar (desligado)', async () => {
    const { deps } = makeDeps(clock(), { environment: 'preview', turnstileSecret: undefined });
    assert.equal((await post(deps, { target: 'exemplo.com.br' })).status, 200);
  });

  it('com chave: sem token é 400 captcha_required', async () => {
    const { deps, counters } = makeDeps(clock(), { environment: 'production', turnstileSecret: 'segredo-de-teste' });
    const response = await post(deps, { target: 'exemplo.com.br' });
    assert.equal(response.status, 400);
    assert.equal(errorOf(response).code, 'captcha_required');
    assert.equal(counters.fetch, 0);
  });

  it('com chave: token recusado pelo siteverify é 403 captcha_failed', async () => {
    const { deps, counters } = makeDeps(clock(), {
      environment: 'production',
      turnstileSecret: 'segredo-de-teste',
      fetchFn: async () => new Response(JSON.stringify({ success: false }), { status: 200 }),
    });
    const response = await post(deps, { target: 'exemplo.com.br', turnstileToken: 'token-ruim' });
    assert.equal(response.status, 403);
    assert.equal(errorOf(response).code, 'captcha_failed');
    assert.equal(counters.runner, 0);
  });

  it('com chave: token válido segue e o siteverify recebe segredo, token e IP', async () => {
    let seen: { url: string; body: string } | undefined;
    const { deps, counters } = makeDeps(clock(), {
      environment: 'production',
      turnstileSecret: 'segredo-de-teste',
      fetchFn: async (url, init) => {
        seen = { url, body: String(init.body) };
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      },
    });
    const response = await post(deps, { target: 'exemplo.com.br', turnstileToken: 'token-bom' }, { ip: '198.51.100.9' });
    assert.equal(response.status, 200);
    assert.equal(counters.runner, 1);
    assert.equal(seen?.url, 'https://challenges.cloudflare.com/turnstile/v0/siteverify');
    const form = new URLSearchParams(seen?.body);
    assert.equal(form.get('secret'), 'segredo-de-teste');
    assert.equal(form.get('response'), 'token-bom');
    assert.equal(form.get('remoteip'), '198.51.100.9');
  });

  it('com chave: erro de rede no siteverify falha fechada (503)', async () => {
    const { deps, counters } = makeDeps(clock(), {
      environment: 'production',
      turnstileSecret: 'segredo-de-teste',
      fetchFn: async () => {
        throw new Error('rede caiu');
      },
    });
    const response = await post(deps, { target: 'exemplo.com.br', turnstileToken: 't' });
    assert.equal(response.status, 503);
    assert.equal(errorOf(response).code, 'captcha_unavailable');
    assert.equal(counters.runner, 0);
  });
});

describe('contrato e erros gerais', () => {
  it('ferramenta sem runner: 501 e nunca resultado inventado', async () => {
    const { deps } = makeDeps(clock(), { runners: {} });
    const response = await post(deps, { target: 'exemplo.com.br' });
    assert.equal(response.status, 501);
    assert.equal(errorOf(response).code, 'not_implemented');
    assert.equal('score' in response.body, false);
  });

  it('o registro real só tem runners implementados: por enquanto, apenas domain', async () => {
    const { RUNNERS } = await import('../../server-lib/tools/runners.js');
    assert.deepEqual(Object.keys(RUNNERS), ['domain']);
  });

  it('cert e headers ainda não têm runner: 501 pelo registro real', async () => {
    const { RUNNERS } = await import('../../server-lib/tools/runners.js');
    const { deps } = makeDeps(clock(), { runners: RUNNERS });
    for (const tool of ['cert', 'headers']) {
      const response = await post(deps, { target: 'exemplo.com.br' }, { tool });
      assert.equal(response.status, 501);
    }
  });

  it('método diferente de POST: 405 com Allow', async () => {
    const { deps } = makeDeps(clock());
    const response = await post(deps, {}, { method: 'GET' });
    assert.equal(response.status, 405);
    assert.equal(response.headers.Allow, 'POST');
  });

  it('ferramenta desconhecida: 404', async () => {
    const { deps } = makeDeps(clock());
    const response = await post(deps, { target: 'exemplo.com.br' }, { tool: 'portscan' });
    assert.equal(response.status, 404);
    assert.equal(errorOf(response).code, 'unknown_tool');
  });

  for (const [name, body] of [
    ['sem corpo', undefined],
    ['null', null],
    ['array', []],
    ['texto que não é JSON', 'isso não é json'],
  ] as const) {
    it(`corpo inválido (${name}): 400`, async () => {
      const { deps } = makeDeps(clock());
      const response = await post(deps, body);
      assert.equal(response.status, 400);
      assert.equal(errorOf(response).code, 'invalid_body');
    });
  }

  it('corpo como string JSON é aceito', async () => {
    const { deps } = makeDeps(clock());
    assert.equal((await post(deps, JSON.stringify({ target: 'exemplo.com.br' }))).status, 200);
  });

  it('target ausente ou de tipo errado: 400 invalid_target', async () => {
    const { deps } = makeDeps(clock());
    assert.equal(errorOf(await post(deps, {})).code, 'invalid_target');
    assert.equal(errorOf(await post(deps, { target: ['a.com'] })).code, 'invalid_target');
  });

  it('respostas nunca são cacheáveis pelo navegador', async () => {
    const { deps } = makeDeps(clock());
    assert.equal((await post(deps, { target: 'exemplo.com.br' })).headers['Cache-Control'], 'no-store');
    assert.equal((await post(deps, { target: 'localhost' })).headers['Cache-Control'], 'no-store');
  });

  it('resposta 200 tem exatamente os campos do contrato', async () => {
    const c = clock();
    const { deps } = makeDeps(c);
    const result = resultOf(await post(deps, { target: 'exemplo.com.br' }));
    assert.deepEqual(Object.keys(result).sort(), ['cached', 'checkedAt', 'checks', 'grade', 'notVerified', 'score', 'target', 'tool']);
    assert.equal(result.tool, 'domain');
    assert.equal(result.checkedAt, new Date(T0).toISOString());
  });

  it('o runner recebe só o hostname normalizado, o domínio registrável e o fetch seguro', async () => {
    let received: Record<string, unknown> | undefined;
    let seenSignal: AbortSignal | undefined;
    const safeFetch = async (_url: string, options?: { signal?: AbortSignal }) => {
      seenSignal = options?.signal;
      return { url: 'https://x.com.br/', status: 200, headers: {}, body: new Uint8Array(), truncated: false, redirects: [] };
    };
    const { deps } = makeDeps(clock(), {
      safeFetch,
      runners: {
        domain: async (context) => {
          received = { ...context };
          return FAKE_OUTPUT;
        },
      },
    });
    await post(deps, { target: 'https://WWW.Exemplo.com.br:8443/x' });
    assert.equal(received?.target, 'www.exemplo.com.br');
    assert.equal(received?.registrableDomain, 'exemplo.com.br');
    assert.equal(received?.tool, 'domain');
    // O fetch entregue ao runner já vem ligado ao sinal do prazo total.
    assert.ok(received?.signal instanceof AbortSignal);
    await (received?.fetch as (url: string) => Promise<unknown>)('https://x.com.br/');
    assert.equal(seenSignal, received?.signal);
  });

  it('prazo total estourado: 504 target_timeout', async () => {
    const { deps } = makeDeps(clock(), {
      totalTimeoutMs: 20,
      runners: { domain: () => new Promise(() => {}) },
    });
    const response = await post(deps, { target: 'exemplo.com.br' });
    assert.equal(response.status, 504);
    assert.equal(errorOf(response).code, 'target_timeout');
  });

  it('erro inesperado do runner vira 500 sem vazar a mensagem', async () => {
    const { deps } = makeDeps(clock(), {
      runners: {
        domain: async () => {
          throw new Error('SEGREDO interno: senha=123');
        },
      },
    });
    const original = console.error;
    console.error = () => {};
    try {
      const response = await post(deps, { target: 'exemplo.com.br' });
      assert.equal(response.status, 500);
      assert.equal(errorOf(response).code, 'internal_error');
      assert.equal(JSON.stringify(response.body).includes('SEGREDO'), false);
    } finally {
      console.error = original;
    }
  });
});

describe('resultado do runner é conferido', () => {
  const run = async (output: unknown) => {
    const { deps } = makeDeps(clock(), { runners: { domain: async () => output as never } });
    return post(deps, { target: 'exemplo.com.br' });
  };

  it('campos extras e tentativa de trocar o alvo são descartados', async () => {
    const response = await run({ ...FAKE_OUTPUT, target: 'outro.com', tool: 'cert', cached: true, extra: 'x' });
    assert.equal(response.status, 200);
    const result = resultOf(response);
    assert.equal(result.target, 'exemplo.com.br');
    assert.equal(result.tool, 'domain');
    assert.equal(result.cached, false);
    assert.equal('extra' in result, false);
  });

  const bad: Array<[string, unknown]> = [
    ['nulo', null],
    ['nota fora de 0–100', { ...FAKE_OUTPUT, score: 101 }],
    ['nota quebrada', { ...FAKE_OUTPUT, score: 80.5 }],
    ['conceito inválido', { ...FAKE_OUTPUT, grade: 'S' }],
    ['nota sem conceito', { ...FAKE_OUTPUT, grade: null }],
    ['conceito sem nota', { ...FAKE_OUTPUT, score: null }],
    ['sem verificações', { ...FAKE_OUTPUT, checks: [] }],
    ['status inválido', { ...FAKE_OUTPUT, checks: [{ ...FAKE_OUTPUT.checks[0], status: 'otimo' }] }],
    ['evidência ausente', { ...FAKE_OUTPUT, checks: [{ ...FAKE_OUTPUT.checks[0], evidence: undefined }] }],
    ['notVerified ausente', { ...FAKE_OUTPUT, notVerified: undefined }],
    ['CTA com link externo', { ...FAKE_OUTPUT, cta: { label: 'x', href: 'https://evil.example/' } }],
    [
      'nota sem nenhuma verificação real por trás',
      { ...FAKE_OUTPUT, checks: [{ ...FAKE_OUTPUT.checks[0], status: 'not_verified' }] },
    ],
  ];
  for (const [name, output] of bad) {
    it(`formato inesperado (${name}): 502 invalid_result e nada é exibido`, async () => {
      const response = await run(output);
      assert.equal(response.status, 502);
      assert.equal(errorOf(response).code, 'invalid_result');
    });
  }

  it('sem nota (nada verificado) é permitido quando tudo está "não verificado"', async () => {
    const response = await run({
      score: null,
      grade: null,
      checks: [{ ...FAKE_OUTPUT.checks[0], status: 'not_verified' }],
      notVerified: ['check-de-teste'],
    });
    assert.equal(response.status, 200);
    assert.equal(resultOf(response).score, null);
  });
});

describe('armazenamento indisponível', () => {
  it('sem store (produção sem Redis): 503 service_unavailable', async () => {
    const { deps, counters } = makeDeps(clock(), { store: null });
    const response = await post(deps, { target: 'exemplo.com.br' });
    assert.equal(response.status, 503);
    assert.equal(errorOf(response).code, 'service_unavailable');
    assert.equal(counters.runner, 0);
  });

  it('contador do limitador falhando: falha fechada (503), nunca sem limite', async () => {
    const broken: Store = {
      kind: 'redis',
      incr: async () => {
        throw new Error('redis fora');
      },
      get: async () => null,
      set: async () => {},
    };
    const { deps, counters } = makeDeps(clock(), { store: broken });
    const response = await post(deps, { target: 'exemplo.com.br' });
    assert.equal(response.status, 503);
    assert.equal(counters.runner, 0);
  });

  it('cache falhando não derruba o pedido', async () => {
    const flaky: Store = {
      kind: 'redis',
      incr: async () => ({ count: 1, ttlSeconds: 60 }),
      get: async () => {
        throw new Error('redis fora');
      },
      set: async () => {
        throw new Error('redis fora');
      },
    };
    const { deps } = makeDeps(clock(), { store: flaky });
    assert.equal((await post(deps, { target: 'exemplo.com.br' })).status, 200);
  });
});
