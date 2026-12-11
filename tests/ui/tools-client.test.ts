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
  sortChecks,
} from '../../src/lib/toolsClient.js';
import type { ToolCheck, ToolClientError, ToolOutcome, ToolResult } from '../../src/lib/toolsClient.js';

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

  it('o que precisa de ação aparece primeiro e a ordem original é mantida dentro do mesmo status', () => {
    const sorted = sortChecks([
      check('a', 'ok'),
      check('b', 'info'),
      check('c', 'fail'),
      check('d', 'not_verified'),
      check('e', 'weak'),
      check('f', 'fail'),
      check('g', 'partial'),
    ]).map((item) => item.id);
    assert.deepEqual(sorted, ['c', 'f', 'e', 'g', 'd', 'a', 'b']);
  });

  it('sortChecks não altera a lista original', () => {
    const original = [check('a', 'ok'), check('b', 'fail')];
    sortChecks(original);
    assert.deepEqual(original.map((item) => item.id), ['a', 'b']);
  });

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
