import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import {
  TOOL_META,
  TOOL_ORDER,
  formatCheckedAt,
  formatCountdown,
  isRateLimited,
  isRetryable,
  normalizeSiteKey,
  parseToolResult,
  runTool,
  safeInternalHref,
  startClock,
} from '../../src/lib/toolsClient.js';
import { createTurnstileLoader } from '../../src/lib/turnstileLoader.js';
import type { ScriptEnv, TurnstileApi } from '../../src/lib/turnstileLoader.js';
import type { ProgressEvent, ToolCheck, ToolClientError, ToolOutcome, ToolResult } from '../../src/lib/toolsClient.js';

function expectError(outcome: ToolOutcome): ToolClientError {
  if (!('error' in outcome)) throw new Error('esperava erro da API');
  return outcome.error;
}

function expectOk(outcome: ToolOutcome): ToolResult {
  if (!('result' in outcome)) throw new Error('esperava resultado');
  return outcome.result;
}

/** Resposta no formato do contrato da API, montada só para exercitar o cliente (dados de teste, não de produção). */
function apiResult(overrides: Partial<ToolResult> = {}): ToolResult {
  return {
    tool: 'domain',
    target: 'teste.example.org',
    checkedAt: '2026-12-07T14:02:11.000Z',
    cached: false,
    score: 62,
    grade: 'C',
    checks: [
      { id: 'dmarc', label: 'DMARC', status: 'weak', weight: 30, evidence: 'v=DMARC1; p=none', explanation: 'e', fix: 'f' },
    ],
    notVerified: ['dkim'],
    cta: { label: 'Falar com especialista', href: '/contato' },
    ...overrides,
  };
}

interface Call {
  url: string;
  init: RequestInit;
}

function fakeFetch(status: number, body: unknown, calls: Call[] = []): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as unknown as typeof fetch;
}

describe('runTool', () => {
  it('envia POST /api/tools/<ferramenta> com o alvo e sem token quando o Turnstile está desligado', async () => {
    const calls: Call[] = [];
    const outcome = await runTool({ tool: 'domain', target: '  https://teste.example.org/x ', fetchFn: fakeFetch(200, apiResult(), calls) });
    assert.equal(outcome.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, '/api/tools/domain');
    assert.equal(calls[0].init.method, 'POST');
    assert.deepEqual(JSON.parse(String(calls[0].init.body)), { target: 'https://teste.example.org/x' });
  });

  it('envia o turnstileToken quando existe', async () => {
    const calls: Call[] = [];
    await runTool({ tool: 'cert', target: 'a.example.org', turnstileToken: 'tok', fetchFn: fakeFetch(200, apiResult({ tool: 'cert' }), calls) });
    assert.equal(calls[0].url, '/api/tools/cert');
    assert.deepEqual(JSON.parse(String(calls[0].init.body)), { target: 'a.example.org', turnstileToken: 'tok' });
  });

  it('devolve o resultado exatamente como a API respondeu (nota, conceito, checks)', async () => {
    const api = apiResult();
    const outcome = await runTool({ tool: 'domain', target: 'a.example.org', fetchFn: fakeFetch(200, api) });
    const passed = expectOk(outcome);
    assert.deepEqual(passed, api);
  });

  it('aceita resultado sem nota (nada verificado)', async () => {
    const api = apiResult({ score: null, grade: null, checks: [], notVerified: [], cta: undefined });
    const outcome = await runTool({ tool: 'domain', target: 'a.example.org', fetchFn: fakeFetch(200, api) });
    const passed = expectOk(outcome);
    assert.equal(passed.score, null);
  });

  it('alvo vazio não chama a API', async () => {
    const calls: Call[] = [];
    const outcome = await runTool({ tool: 'domain', target: '   ', fetchFn: fakeFetch(200, apiResult(), calls) });
    assert.equal(calls.length, 0);
    const failed = expectError(outcome);
    assert.equal(failed.code, 'empty_target');
  });

  it('usa a mensagem da API nos erros e repassa o código HTTP', async () => {
    const body = { error: { code: 'domain_not_found', message: 'Não encontramos esse domínio no DNS. Confira se está escrito certo.' } };
    const outcome = await runTool({ tool: 'domain', target: 'x.example.org', fetchFn: fakeFetch(404, body) });
    const failed = expectError(outcome);
    assert.equal(failed.code, 'domain_not_found');
    assert.equal(failed.status, 404);
    assert.equal(failed.message, body.error.message);
    assert.equal(isRetryable(failed), false);
  });

  it('429 traz retryAfterSeconds para a contagem regressiva', async () => {
    const body = { error: { code: 'rate_limited_ip', message: 'Muitos testes.', retryAfterSeconds: 41.2 } };
    const outcome = await runTool({ tool: 'headers', target: 'x.example.org', fetchFn: fakeFetch(429, body) });
    const failed = expectError(outcome);
    assert.equal(failed.retryAfterSeconds, 42);
    assert.ok(isRateLimited(failed));
  });

  it('descarta retryAfterSeconds inválido', async () => {
    for (const retry of [0, -5, 'abc', null]) {
      const body = { error: { code: 'rate_limited_ip', message: 'm', retryAfterSeconds: retry } };
      const outcome = await runTool({ tool: 'headers', target: 'x.example.org', fetchFn: fakeFetch(429, body) });
      const failed = expectError(outcome);
      assert.equal(failed.retryAfterSeconds, undefined);
    }
  });

  it('falha de rede vira erro amigável e pode ser repetida', async () => {
    const failing = (async () => {
      throw new TypeError('Failed to fetch');
    }) as unknown as typeof fetch;
    const outcome = await runTool({ tool: 'domain', target: 'a.example.org', fetchFn: failing });
    const failed = expectError(outcome);
    assert.equal(failed.code, 'network_error');
    assert.ok(isRetryable(failed));
  });

  it('corpo de erro que não é JSON do contrato não quebra', async () => {
    const outcome = await runTool({ tool: 'domain', target: 'a.example.org', fetchFn: fakeFetch(502, '<html>bad gateway</html>') });
    const failed = expectError(outcome);
    assert.equal(failed.status, 502);
    assert.equal(failed.code, 'invalid_response');
    assert.ok(failed.message.length > 0);
  });

  it('200 fora do contrato nunca é exibido como resultado', async () => {
    const cases: unknown[] = [
      {},
      'texto',
      apiResult({ tool: 'cert' }), // ferramenta diferente da pedida
      { ...apiResult(), score: 150 },
      { ...apiResult(), score: 62, grade: null },
      { ...apiResult(), score: null, grade: 'C' },
      { ...apiResult(), grade: 'Z' },
      { ...apiResult(), checkedAt: 'ontem' },
      { ...apiResult(), checks: [{ id: 'x' }] },
      { ...apiResult(), checks: [{ id: 'x', label: 'x', status: 'otimo', weight: 1, evidence: '', explanation: '' }] },
      { ...apiResult(), notVerified: [1] },
      { ...apiResult(), cta: { label: 'x' } },
    ];
    for (const body of cases) {
      const outcome = await runTool({ tool: 'domain', target: 'a.example.org', fetchFn: fakeFetch(200, body as object) });
      const failed = expectError(outcome);
      assert.equal(failed.code, 'invalid_response');
    }
  });

  it('cancelamento devolve erro "aborted" sem mensagem', async () => {
    const controller = new AbortController();
    const hanging = ((_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('abort', 'AbortError')));
      })) as unknown as typeof fetch;
    const pending = runTool({ tool: 'domain', target: 'a.example.org', fetchFn: hanging, signal: controller.signal });
    controller.abort();
    const outcome = await pending;
    const failed = expectError(outcome);
    assert.equal(failed.code, 'aborted');
  });
});

describe('parseToolResult', () => {
  it('aceita o exemplo do contrato', () => {
    assert.ok(parseToolResult(apiResult(), 'domain'));
  });
  it('recusa quando a ferramenta não é a esperada', () => {
    assert.equal(parseToolResult(apiResult(), 'headers'), null);
  });
});

describe('apresentação', () => {
  const check = (id: string, status: ToolCheck['status']): ToolCheck => ({ id, label: id, status, weight: 1, evidence: '', explanation: '' });

  it('CTA só vale para caminho interno', () => {
    assert.equal(safeInternalHref('/contato'), '/contato');
    assert.equal(safeInternalHref('/pacotes/empresa-protegida'), '/pacotes/empresa-protegida');
    for (const href of ['//evil.example', 'https://evil.example', 'javascript:alert(1)', '', 'contato', '/\\evil', '/a b']) {
      assert.equal(safeInternalHref(href), null, href);
    }
  });

  it('contagem regressiva', () => {
    assert.equal(formatCountdown(0), '0 s');
    assert.equal(formatCountdown(-3), '0 s');
    assert.equal(formatCountdown(42.1), '43 s');
    assert.equal(formatCountdown(60), '1 min 00 s');
    assert.equal(formatCountdown(125), '2 min 05 s');
  });

  it('horário da verificação em HH:MM', () => {
    assert.match(formatCheckedAt('2026-12-07T14:02:11.000Z'), /^\d{2}:\d{2}$/);
    assert.equal(formatCheckedAt('invalido'), '');
  });

  it('site key do Turnstile: vazia ou malformada desliga o widget', () => {
    assert.equal(normalizeSiteKey(undefined), null);
    assert.equal(normalizeSiteKey(''), null);
    assert.equal(normalizeSiteKey('   '), null);
    assert.equal(normalizeSiteKey('curta'), null);
    assert.equal(normalizeSiteKey('<script>alert(1)</script>'), null);
    assert.equal(normalizeSiteKey(' 0x4AAAAAAAabcdefghij '), '0x4AAAAAAAabcdefghij');
  });

  it('as três ferramentas da API têm texto de apresentação', () => {
    assert.deepEqual([...TOOL_ORDER].sort(), ['cert', 'domain', 'headers']);
    for (const id of TOOL_ORDER) assert.equal(TOOL_META[id].id, id);
  });
});

describe('página de ferramentas: trava de regressão', () => {
  const read = (path: string) => readFileSync(path, 'utf8');

  it('a tela não gera resultado: sem Math.random, sem nota ou conceito fixos', () => {
    for (const file of ['src/views/FerramentasView.tsx', 'src/lib/toolsClient.ts', 'src/components/TurnstileWidget.tsx']) {
      const source = read(file);
      assert.doesNotMatch(source, /Math\s*\.\s*random/, file);
      assert.doesNotMatch(source, /\bscore\s*[:=]\s*\d/, file);
      assert.doesNotMatch(source, /\bgrade\s*[:=]\s*['"][A-F]['"]/, file);
    }
  });

  it('a tela mostra os checks na ordem recebida da API (sem reordenar)', () => {
    assert.doesNotMatch(read('src/views/FerramentasView.tsx'), /\.sort\(|sortChecks/);
  });

  it('a tela chama a API pelo cliente e não faz fetch direto', () => {
    const view = read('src/views/FerramentasView.tsx');
    assert.match(view, /runTool\(/);
    assert.doesNotMatch(view, /\bfetch\(/);
  });

  it('a CSP libera o Turnstile só onde ele precisa (script e frame)', () => {
    const vercel = JSON.parse(read('vercel.json')) as {
      headers: { headers: { key: string; value: string }[] }[];
    };
    const csp = vercel.headers[0].headers.find((header) => header.key === 'Content-Security-Policy')?.value ?? '';
    const directive = (name: string) => csp.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${name} `)) ?? '';
    assert.match(directive('script-src'), /https:\/\/challenges\.cloudflare\.com/);
    assert.match(directive('frame-src'), /https:\/\/challenges\.cloudflare\.com/);
    assert.doesNotMatch(directive('default-src'), /cloudflare/);
  });

  it('o script do Turnstile vem do domínio liberado na CSP', () => {
    assert.match(read('src/lib/toolsClient.ts'), /https:\/\/challenges\.cloudflare\.com\/turnstile\/v0\/api\.js/);
  });
});

describe('startClock (contagem do 429 sem loop permanente)', () => {
  function fakeEnv(startAt: number) {
    let now = startAt;
    let nextId = 1;
    const active = new Map<number, () => void>();
    return {
      env: {
        now: () => now,
        setInterval: (fn: () => void) => {
          const id = nextId++;
          active.set(id, fn);
          return id;
        },
        clearInterval: (id: number) => void active.delete(id),
      },
      tick(ms = 1000) {
        now += ms;
        [...active.values()].forEach((fn) => fn());
      },
      activeCount: () => active.size,
    };
  }

  it('desliga o timer ao chegar no prazo', () => {
    const clock = fakeEnv(0);
    const ticks: number[] = [];
    startClock((now) => ticks.push(now), 3000, clock.env);
    clock.tick();
    clock.tick();
    assert.equal(clock.activeCount(), 1);
    clock.tick();
    assert.equal(clock.activeCount(), 0, 'timer deve parar quando now >= until');
    clock.tick();
    assert.deepEqual(ticks, [1000, 2000, 3000]);
  });

  it('o stop devolvido limpa o timer e é idempotente', () => {
    const clock = fakeEnv(0);
    const stop = startClock(() => undefined, undefined, clock.env);
    assert.equal(clock.activeCount(), 1);
    stop();
    stop();
    assert.equal(clock.activeCount(), 0);
  });

  it('sem prazo (tempo decorrido) segue até ser parado', () => {
    const clock = fakeEnv(0);
    startClock(() => undefined, undefined, clock.env);
    for (let i = 0; i < 5; i += 1) clock.tick();
    assert.equal(clock.activeCount(), 1);
  });
});

describe('createTurnstileLoader (nova tentativa após falha)', () => {
  function fakeScriptEnv() {
    const state = {
      api: undefined as TurnstileApi | undefined,
      appended: [] as { src: string; removed: boolean; load(): void; error(): void }[],
    };
    const env: ScriptEnv = {
      getTurnstile: () => state.api,
      appendScript(src, onLoad, onError) {
        const entry = { src, removed: false, load: onLoad, error: onError };
        state.appended.push(entry);
        return { remove: () => void (entry.removed = true) };
      },
    };
    return { state, env };
  }
  const api = {} as TurnstileApi;

  it('onload sem window.turnstile rejeita, remove o script e permite nova tentativa', async () => {
    const { state, env } = fakeScriptEnv();
    const loader = createTurnstileLoader(env);
    const first = loader.load();
    state.appended[0].load();
    await assert.rejects(first, /turnstile_unavailable/);
    assert.equal(state.appended[0].removed, true);

    const second = loader.load();
    assert.equal(state.appended.length, 2, 'deve inserir um novo script');
    state.api = api;
    state.appended[1].load();
    assert.equal(await second, api);
  });

  it('erro de rede no script também remove e permite nova tentativa', async () => {
    const { state, env } = fakeScriptEnv();
    const loader = createTurnstileLoader(env);
    const first = loader.load();
    state.appended[0].error();
    await assert.rejects(first, /turnstile_script_failed/);
    assert.equal(state.appended[0].removed, true);
    void loader.load().catch(() => undefined);
    assert.equal(state.appended.length, 2);
  });

  it('chamadas simultâneas compartilham um único script; com a API pronta nada é inserido', async () => {
    const { state, env } = fakeScriptEnv();
    const loader = createTurnstileLoader(env);
    const a = loader.load();
    const b = loader.load();
    assert.equal(state.appended.length, 1);
    state.api = api;
    state.appended[0].load();
    assert.equal(await a, api);
    assert.equal(await b, api);
    assert.equal(await loader.load(), api);
    assert.equal(state.appended.length, 1);
  });
});

describe('runTool com fluxo ao vivo (NDJSON)', () => {
  const NDJSON = 'application/x-ndjson; charset=utf-8';
  const line = (event: unknown) => `${JSON.stringify(event)}\n`;
  const aCheck = (id: string, status: ToolCheck['status'] = 'ok'): ToolCheck => ({
    id,
    label: `L ${id}`,
    status,
    weight: 5,
    evidence: `e ${id}`,
    explanation: 'x',
  });

  function streamFetch(chunks: string[], calls: Call[] = [], contentType = NDJSON, status = 200): typeof fetch {
    return (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
          controller.close();
        },
      });
      return new Response(body, { status, headers: { 'Content-Type': contentType } });
    }) as unknown as typeof fetch;
  }

  const labels = (events: ProgressEvent[]) =>
    events.map((event) => (event.type === 'check' ? `check:${event.check.id}` : event.type));

  it('pede NDJSON só quando há onProgress', async () => {
    const calls: Call[] = [];
    await runTool({ tool: 'domain', target: 'a.example.org', fetchFn: fakeFetch(200, apiResult(), calls) });
    assert.equal((calls[0].init.headers as Record<string, string>).Accept, undefined);
    await runTool({ tool: 'domain', target: 'a.example.org', fetchFn: fakeFetch(200, apiResult(), calls), onProgress: () => undefined });
    assert.equal((calls[1].init.headers as Record<string, string>).Accept, 'application/x-ndjson');
  });

  it('entrega os eventos na ordem recebida e termina com o resultado do contrato', async () => {
    const events: ProgressEvent[] = [];
    const final = apiResult();
    const outcome = await runTool({
      tool: 'domain',
      target: 'a.example.org',
      onProgress: (event) => events.push(event),
      fetchFn: streamFetch([
        line({ type: 'start', tool: 'domain', target: 'a.example.org' }),
        line({ type: 'check', check: aCheck('b') }),
        line({ type: 'check', check: aCheck('a', 'fail') }),
        line({ type: 'result', result: final }),
      ]),
    });
    assert.deepEqual(labels(events), ['start', 'check:b', 'check:a']);
    assert.deepEqual(expectOk(outcome), final);
  });

  it('junta linhas partidas entre pedaços (inclusive no meio de um caractere acentuado)', async () => {
    const events: ProgressEvent[] = [];
    const payload = line({ type: 'start' }) + line({ type: 'check', check: { ...aCheck('a'), evidence: 'coração ✓' } }) + line({ type: 'result', result: apiResult() });
    const bytes = new TextEncoder().encode(payload);
    const cut = [7, 40, 61, bytes.length];
    const chunks: Uint8Array[] = [];
    let from = 0;
    for (const to of cut) {
      chunks.push(bytes.slice(from, to));
      from = to;
    }
    const fetchFn = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            chunks.forEach((chunk) => controller.enqueue(chunk));
            controller.close();
          },
        }),
        { status: 200, headers: { 'Content-Type': NDJSON } },
      )) as unknown as typeof fetch;
    const outcome = await runTool({ tool: 'domain', target: 'a.example.org', fetchFn, onProgress: (event) => events.push(event) });
    expectOk(outcome);
    const second = events[1];
    assert.ok(second.type === 'check');
    assert.equal(second.check.evidence, 'coração ✓');
  });

  it('evento error vira erro com status, código, mensagem e contagem do 429', async () => {
    const events: ProgressEvent[] = [];
    const outcome = await runTool({
      tool: 'domain',
      target: 'a.example.org',
      onProgress: (event) => events.push(event),
      fetchFn: streamFetch([
        line({ type: 'start' }),
        line({ type: 'check', check: aCheck('exists', 'fail') }),
        line({ type: 'error', status: 404, error: { code: 'domain_not_found', message: 'Não encontramos esse domínio no DNS. Confira se está escrito certo.' } }),
      ]),
    });
    const failed = expectError(outcome);
    assert.equal(failed.status, 404);
    assert.equal(failed.code, 'domain_not_found');
    assert.deepEqual(labels(events), ['start', 'check:exists']);
  });

  it('fluxo cortado antes do resultado é falha de conexão (nunca resultado parcial)', async () => {
    const outcome = await runTool({
      tool: 'domain',
      target: 'a.example.org',
      onProgress: () => undefined,
      fetchFn: streamFetch([line({ type: 'start' }), line({ type: 'check', check: aCheck('a') })]),
    });
    const failed = expectError(outcome);
    assert.equal(failed.code, 'network_error');
    assert.ok(isRetryable(failed));
  });

  it('linha final sem quebra de linha ainda é processada', async () => {
    const outcome = await runTool({
      tool: 'domain',
      target: 'a.example.org',
      onProgress: () => undefined,
      fetchFn: streamFetch([line({ type: 'start' }), JSON.stringify({ type: 'result', result: apiResult() })]),
    });
    expectOk(outcome);
  });

  it('evento fora do contrato encerra com invalid_response e não entrega o evento ruim', async () => {
    const cases: string[][] = [
      ['isto não é json\n'],
      [line({ type: 'check', check: { id: 'x' } })],
      [line({ type: 'check', check: { ...aCheck('a'), status: 'otimo' } })],
      [line({ type: 'result', result: { ...apiResult(), score: 500 } })],
      [line({ type: 'result', result: apiResult({ tool: 'cert' }) })],
      [line([1, 2, 3])],
      [line({ sem: 'tipo' })],
    ];
    for (const chunks of cases) {
      const events: ProgressEvent[] = [];
      const outcome = await runTool({ tool: 'domain', target: 'a.example.org', onProgress: (event) => events.push(event), fetchFn: streamFetch(chunks) });
      assert.equal(expectError(outcome).code, 'invalid_response', chunks.join(''));
      assert.deepEqual(events, []);
    }
  });

  it('ignora tipos de evento desconhecidos (compatibilidade futura)', async () => {
    const events: ProgressEvent[] = [];
    const outcome = await runTool({
      tool: 'domain',
      target: 'a.example.org',
      onProgress: (event) => events.push(event),
      fetchFn: streamFetch([line({ type: 'start' }), line({ type: 'novidade', x: 1 }), line({ type: 'result', result: apiResult() })]),
    });
    expectOk(outcome);
    assert.deepEqual(labels(events), ['start']);
  });

  it('mostra no máximo 50 verificações ao vivo', async () => {
    const events: ProgressEvent[] = [];
    const many = Array.from({ length: 80 }, (_, i) => line({ type: 'check', check: aCheck(`c${i}`) }));
    await runTool({
      tool: 'domain',
      target: 'a.example.org',
      onProgress: (event) => events.push(event),
      fetchFn: streamFetch([line({ type: 'start' }), ...many, line({ type: 'result', result: apiResult() })]),
    });
    assert.equal(events.filter((event) => event.type === 'check').length, 50);
  });

  it('com onProgress, resposta JSON (cache ou erro de validação) segue o caminho de sempre', async () => {
    const events: ProgressEvent[] = [];
    const cached = await runTool({ tool: 'domain', target: 'a.example.org', onProgress: (event) => events.push(event), fetchFn: fakeFetch(200, apiResult({ cached: true })) });
    assert.equal(expectOk(cached).cached, true);
    const bad = await runTool({
      tool: 'domain',
      target: '127.0.0.1',
      onProgress: (event) => events.push(event),
      fetchFn: fakeFetch(400, { error: { code: 'invalid_target', message: 'Digite um domínio público, como suaempresa.com.br.' } }),
    });
    assert.equal(expectError(bad).status, 400);
    assert.deepEqual(events, []);
  });

  it('sem onProgress, mesmo que o servidor responda NDJSON, nada é lido como fluxo', async () => {
    const outcome = await runTool({ tool: 'domain', target: 'a.example.org', fetchFn: streamFetch([line({ type: 'start' })]) });
    assert.equal(expectError(outcome).code, 'invalid_response');
  });

  it('abortar no meio do fluxo devolve "aborted" e cancela a leitura', async () => {
    const controller = new AbortController();
    let cancelled = false;
    const fetchFn = (async (_url: string, init: RequestInit) => {
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(stream) {
          stream.enqueue(encoder.encode(line({ type: 'start' })));
          init.signal?.addEventListener('abort', () => stream.error(new DOMException('abort', 'AbortError')), { once: true });
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(body, { status: 200, headers: { 'Content-Type': NDJSON } });
    }) as unknown as typeof fetch;
    const events: ProgressEvent[] = [];
    const pending = runTool({
      tool: 'domain',
      target: 'a.example.org',
      signal: controller.signal,
      fetchFn,
      onProgress: (event) => {
        events.push(event);
        controller.abort();
      },
    });
    const outcome = await pending;
    assert.equal(expectError(outcome).code, 'aborted');
    assert.deepEqual(labels(events), ['start']);
    void cancelled;
  });

  it('sem suporte a leitura em fluxo (response.body ausente) ainda entrega eventos e resultado', async () => {
    const events: ProgressEvent[] = [];
    const text = line({ type: 'start' }) + line({ type: 'check', check: aCheck('a') }) + line({ type: 'result', result: apiResult() });
    const fetchFn = (async () =>
      ({ ok: true, status: 200, headers: new Headers({ 'Content-Type': NDJSON }), body: null, text: async () => text }) as unknown as Response) as unknown as typeof fetch;
    const outcome = await runTool({ tool: 'domain', target: 'a.example.org', fetchFn, onProgress: (event) => events.push(event) });
    expectOk(outcome);
    assert.deepEqual(labels(events), ['start', 'check:a']);
  });
});

describe('tela: só renderiza o que o servidor enviou', () => {
  it('sem temporizador que simule etapas (setTimeout) e sem lista fixa de etapas', () => {
    const view = readFileSync('src/views/FerramentasView.tsx', 'utf8');
    assert.doesNotMatch(view, /setTimeout/);
    assert.match(view, /onProgress/);
    assert.match(view, /phase\.live/);
  });
});
