import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createHeadersRunner, isolated, WEIGHTS } from '../../server-lib/tools/headers.js';
import type { ToolContext } from '../../server-lib/tools/pipeline.js';
import { createSafeFetch, type SafeFetchOptions, type SafeFetchResult } from '../../server-lib/tools/safe-fetch.js';
import { ToolError, type CheckStatus, type ToolCheck } from '../../server-lib/tools/types.js';
import { errorOf, makeDeps, post, resultOf } from './helpers.js';

const D = 'exemplo.com.br';
type RawHeaders = Record<string, string | string[] | undefined>;

/** Cabeçalhos de um site bem configurado. Valores só de teste. */
const GOOD: RawHeaders = {
  'strict-transport-security': 'max-age=31536000; includeSubDomains; preload',
  'content-security-policy': "default-src 'self'; script-src 'self' 'nonce-abc123'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'set-cookie': ['sid=VALOR-SECRETO-1; Path=/; Secure; HttpOnly; SameSite=Lax'],
  server: 'nginx',
};

interface FetchCall {
  url: string;
  options: SafeFetchOptions | undefined;
}

interface RunOptions {
  status?: number;
  url?: string;
  redirects?: string[];
  body?: Uint8Array;
  controller?: AbortController;
  onCheck?: ToolContext['onCheck'];
  target?: string;
  domain?: string;
  timeoutMs?: number;
  fetchImpl?: ToolContext['fetch'];
}

/** `without` remove cabeçalhos do conjunto bom; `extra` acrescenta/substitui. */
function headers(extra: RawHeaders = {}, without: string[] = []): RawHeaders {
  const merged: RawHeaders = { ...GOOD, ...extra };
  for (const name of without) delete merged[name];
  return merged;
}

async function run(raw: RawHeaders, options: RunOptions = {}) {
  const calls: FetchCall[] = [];
  const target = options.target ?? D;
  const controller = options.controller ?? new AbortController();
  const fetchImpl: ToolContext['fetch'] =
    options.fetchImpl ??
    (async (url, fetchOptions) => {
      calls.push({ url, options: fetchOptions });
      const result: SafeFetchResult = {
        url: options.url ?? `https://${target}/`,
        status: options.status ?? 200,
        headers: raw,
        body: options.body ?? new Uint8Array(),
        truncated: false,
        redirects: options.redirects ?? [],
      };
      return result;
    });
  const context: ToolContext = {
    tool: 'headers',
    target,
    registrableDomain: options.domain ?? D,
    addresses: [],
    fetch: fetchImpl,
    signal: controller.signal,
    now: () => new Date(0),
    ...(options.onCheck ? { onCheck: options.onCheck } : {}),
  };
  const output = await createHeadersRunner(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {})(context);
  const byId = (id: string): ToolCheck => {
    const found = output.checks.find((item) => item.id === id);
    assert.ok(found, `verificação ${id} presente`);
    return found;
  };
  return { output, calls, byId };
}

async function statusOf(id: string, raw: RawHeaders, options?: RunOptions): Promise<CheckStatus> {
  return (await run(raw, options)).byId(id).status;
}

describe('headers: site bem configurado', () => {
  it('tudo OK = 100 (A), ids na ordem, informativos fora da nota, CTA neutra', async () => {
    const { output, byId } = await run(GOOD);
    assert.equal(output.score, 100);
    assert.equal(output.grade, 'A');
    assert.deepEqual(output.notVerified, []);
    assert.deepEqual(
      output.checks.map((item) => item.id),
      ['response', 'hsts', 'csp', 'framing', 'nosniff', 'referrer', 'permissions', 'cookies', 'server_version', 'coop', 'corp', 'cdn'],
    );
    for (const id of ['hsts', 'csp', 'framing', 'nosniff', 'referrer', 'permissions', 'cookies', 'server_version']) {
      assert.equal(byId(id).status, 'ok', id);
    }
    for (const id of ['response', 'coop', 'corp', 'cdn']) {
      assert.equal(byId(id).status, 'info', id);
      assert.equal(byId(id).weight, 0, id);
    }
    assert.deepEqual(output.cta, { label: 'Falar com especialista', href: '/contato' });
  });

  it('pesos da especificação somam 100', () => {
    assert.deepEqual(WEIGHTS, {
      hsts: 20,
      csp: 20,
      framing: 15,
      nosniff: 10,
      referrer: 10,
      permissions: 10,
      cookies: 10,
      server_version: 5,
    });
    assert.equal(Object.values(WEIGHTS).reduce((a, b) => a + b, 0), 100);
  });

  it('a evidência traz os valores reais recebidos', async () => {
    const { byId } = await run(GOOD);
    assert.equal(byId('hsts').evidence, 'max-age=31536000; includeSubDomains; preload');
    assert.equal(byId('referrer').evidence, 'strict-origin-when-cross-origin');
    assert.ok(byId('csp').evidence.includes("script-src 'self' 'nonce-abc123'"));
    assert.equal(byId('server_version').evidence, 'Server: nginx');
  });

  it('nomes de cabeçalho em qualquer caixa são reconhecidos', async () => {
    const { output } = await run({
      'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
      'X-Content-Type-Options': 'NOSNIFF',
      'Referrer-Policy': 'No-Referrer',
      'Permissions-Policy': 'camera=()',
      'Content-Security-Policy': "script-src 'self'; frame-ancestors 'self'",
    });
    assert.equal(output.checks.find((c) => c.id === 'hsts')?.status, 'ok');
    assert.equal(output.checks.find((c) => c.id === 'nosniff')?.status, 'ok');
    assert.equal(output.checks.find((c) => c.id === 'referrer')?.status, 'ok');
    assert.equal(output.checks.find((c) => c.id === 'permissions')?.status, 'ok');
    assert.equal(output.checks.find((c) => c.id === 'csp')?.status, 'ok');
  });
});

describe('headers: uma requisição, só cabeçalhos, nunca o conteúdo', () => {
  it('faz um único GET em https://<alvo>/ com 5 s, pedindo 0 bytes de corpo (maxBytes 0)', async () => {
    const { calls } = await run(GOOD);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, `https://${D}/`);
    assert.equal(calls[0].options?.method, 'GET');
    assert.equal(calls[0].options?.maxBytes, 0);
    assert.equal(calls[0].options?.timeoutMs, 5000);
  });

  it('subdomínio: testa o próprio host digitado, não o domínio principal', async () => {
    const { calls } = await run(GOOD, { target: `www.${D}` });
    assert.equal(calls[0].url, `https://www.${D}/`);
  });

  it('o prazo da requisição é configurável (injetável)', async () => {
    const { calls } = await run(GOOD, { timeoutMs: 1234 });
    assert.equal(calls[0].options?.timeoutMs, 1234);
  });

  it('o corpo da página nunca aparece no resultado nem é consultado', async () => {
    const html = new TextEncoder().encode('<html><meta http-equiv="Content-Security-Policy" content="default-src none">SEGREDO-DO-HTML</html>');
    const { output } = await run(headers({}, ['content-security-policy']), { body: html });
    const text = JSON.stringify(output);
    assert.equal(text.includes('SEGREDO-DO-HTML'), false);
    // a CSP do <meta> no HTML não conta: só o cabeçalho HTTP
    assert.equal(output.checks.find((c) => c.id === 'csp')?.status, 'fail');
  });

  it('o runner declara que conecta ao alvo (o pipeline pré-valida o DNS público)', () => {
    assert.notEqual(createHeadersRunner().connectsToTarget, false);
  });
});

describe('headers: HSTS', () => {
  const cases: Array<[string, string | undefined, CheckStatus]> = [
    ['180 dias exatos com subdomínios', 'max-age=15552000; includeSubDomains', 'ok'],
    ['1 ano com subdomínios e preload', 'max-age=31536000; includeSubDomains; preload', 'ok'],
    ['diretivas em outra caixa e ordem', 'IncludeSubDomains; MAX-AGE=31536000', 'ok'],
    ['max-age entre aspas', 'max-age="31536000"; includeSubDomains', 'ok'],
    ['um segundo abaixo de 180 dias', 'max-age=15551999; includeSubDomains', 'partial'],
    ['sem includeSubDomains', 'max-age=31536000', 'partial'],
    ['curto e sem subdomínios', 'max-age=300', 'partial'],
    ['max-age=0 desliga o HSTS', 'max-age=0; includeSubDomains', 'fail'],
    ['sem max-age', 'includeSubDomains', 'fail'],
    ['max-age inválido', 'max-age=abc; includeSubDomains', 'fail'],
    ['max-age negativo', 'max-age=-1; includeSubDomains', 'fail'],
    ['max-age repetido (o navegador ignora)', 'max-age=31536000; max-age=10; includeSubDomains', 'fail'],
    ['ausente', undefined, 'fail'],
  ];
  for (const [name, value, expected] of cases) {
    it(`${name} → ${expected}`, async () => {
      assert.equal(await statusOf('hsts', headers({ 'strict-transport-security': value })), expected);
    });
  }

  it('só o primeiro cabeçalho vale (lista e vírgula)', async () => {
    assert.equal(
      await statusOf('hsts', headers({ 'strict-transport-security': ['max-age=300', 'max-age=31536000; includeSubDomains'] })),
      'partial',
    );
    assert.equal(
      await statusOf('hsts', headers({ 'strict-transport-security': 'max-age=31536000; includeSubDomains, max-age=0' })),
      'ok',
    );
  });

  it('página final por HTTP: HSTS recebido não vale e a evidência explica', async () => {
    const { byId } = await run(GOOD, { url: `http://${D}/`, redirects: [`http://${D}/`] });
    assert.equal(byId('hsts').status, 'fail');
    assert.ok(byId('hsts').evidence.includes('HTTP'));
  });
});

describe('headers: CSP', () => {
  const cases: Array<[string, string | string[] | undefined, CheckStatus]> = [
    ["script-src restrito a 'self'", "script-src 'self'", 'ok'],
    ['sem script-src, default-src restrito', "default-src 'self'", 'ok'],
    ['script-src com nonce e unsafe-inline (o navegador ignora o inline)', "script-src 'nonce-xyz' 'unsafe-inline'", 'ok'],
    ['script-src com hash', "script-src 'sha256-AbCd=' 'self'", 'ok'],
    ['strict-dynamic com nonce e https: de reserva', "script-src 'nonce-xyz' 'strict-dynamic' https:", 'ok'],
    ['script-src com hosts específicos', 'script-src https://cdn.exemplo.com.br https://*.exemplo.com.br', 'ok'],
    ["unsafe-inline sem nonce/hash", "script-src 'self' 'unsafe-inline'", 'partial'],
    ["unsafe-eval", "script-src 'self' 'unsafe-eval'", 'partial'],
    ["unsafe-inline vindo só do default-src", "default-src 'self' 'unsafe-inline'", 'partial'],
    ['curinga * em script-src', 'script-src *', 'partial'],
    ['https: solto em script-src', 'script-src https:', 'partial'],
    ['data: em script-src', "script-src 'self' data:", 'partial'],
    ['CSP sem nada que limite scripts', "frame-ancestors 'self'; upgrade-insecure-requests", 'partial'],
    ['só Report-Only (cabeçalho do enforcement ausente)', undefined, 'fail'],
  ];
  for (const [name, value, expected] of cases) {
    it(`${name} → ${expected}`, async () => {
      assert.equal(await statusOf('csp', headers({ 'content-security-policy': value })), expected);
    });
  }

  const effective: Array<[string, string, CheckStatus]> = [
    ['exemplo do revisor: script-src-elem * e script-src-attr unsafe-inline sobre default-src none', "default-src 'none'; script-src-elem *; script-src-attr 'unsafe-inline'", 'partial'],
    ['script-src-elem * sobrepõe um script-src restrito', "script-src 'self'; script-src-elem *", 'partial'],
    ['script-src-elem restrito sobrepõe script-src aberto (e attr restrito)', "script-src *; script-src-elem 'self'; script-src-attr 'none'", 'ok'],
    ["script-src-attr 'unsafe-inline' sobrepõe um script-src forte", "script-src 'self'; script-src-attr 'unsafe-inline'", 'partial'],
    ["script-src-attr 'none' sobre script-src forte", "script-src 'self'; script-src-attr 'none'", 'ok'],
    ["script-src-attr com unsafe-inline e nonce: o navegador ignora o inline", "script-src 'self'; script-src-attr 'unsafe-inline' 'nonce-q1'", 'ok'],
    ['só script-src-elem restrito: handlers ficam sem limite (sem fallback)', "script-src-elem 'self'", 'partial'],
    ['só script-src-attr restrito: scripts de elemento ficam sem limite', "script-src-attr 'none'", 'partial'],
    ['default-src com unsafe-inline herdado por elem e attr', "default-src 'self' 'unsafe-inline'", 'partial'],
    ['elem e attr próprios, restritos, sem script-src', "default-src 'self'; script-src-elem 'self'; script-src-attr 'none'", 'ok'],
    ['elem restrito, mas default-src com unsafe-inline herdado só pelo attr', "default-src 'unsafe-inline'; script-src-elem 'self'", 'partial'],
    ["unsafe-eval em script-src continua valendo com elem/attr restritos", "script-src 'self' 'unsafe-eval'; script-src-elem 'self'; script-src-attr 'none'", 'partial'],
    ["sem unsafe-eval em script-src, elem e attr restritos", "script-src 'self'; script-src-elem 'self'; script-src-attr 'none'", 'ok'],
    ['script-src-elem com https: solto', "script-src 'self'; script-src-elem https:", 'partial'],
    ['script-src-elem com strict-dynamic e nonce ignora o https: de reserva', "script-src 'self'; script-src-elem 'nonce-q1' 'strict-dynamic' https:", 'ok'],
    ['fonte desconhecida entre aspas: conservador', "script-src 'self' 'fonte-que-nao-existe'", 'partial'],
    ['fonte ilegível no script-src-attr: conservador', "script-src 'self'; script-src-attr 'none' %%%", 'partial'],
    ['fonte ilegível no default-src: conservador', "default-src 'self' http://", 'partial'],
    ['nonce com valor vazio é ilegível', "script-src 'self' 'nonce-'", 'partial'],
    ['hash com algoritmo inválido é ilegível', "script-src 'self' 'sha1-AbCd='", 'partial'],
    ["lista vazia (script-src sem fontes) equivale a 'none': restritivo", 'script-src; script-src-attr', 'ok'],
  ];
  for (const [name, value, expected] of effective) {
    it(`CSP efetiva: ${name} → ${expected}`, async () => {
      assert.equal(await statusOf('csp', headers({ 'content-security-policy': value })), expected);
    });
  }

  it('o motivo cita o que realmente falhou (elem e attr separados)', async () => {
    const { byId } = await run(
      headers({ 'content-security-policy': "default-src 'none'; script-src-elem *; script-src-attr 'unsafe-inline'" }),
    );
    assert.equal(byId('csp').status, 'partial');
    assert.ok(byId('csp').explanation.includes('qualquer origem (*)'), byId('csp').explanation);
    assert.ok(byId('csp').explanation.includes('script-src-attr'), byId('csp').explanation);
  });

  it('com várias políticas, uma fraca em handlers não anula outra que bloqueia tudo', async () => {
    assert.equal(
      await statusOf('csp', headers({ 'content-security-policy': ["script-src 'self'; script-src-attr 'unsafe-inline'", "script-src 'self'; script-src-attr 'none'"] })),
      'ok',
    );
  });

  it('com várias políticas ilegíveis ou fracas, continua parcial', async () => {
    assert.equal(
      await statusOf('csp', headers({ 'content-security-policy': ["script-src 'self' 'bogus'", "script-src-elem *; script-src 'self'"] })),
      'partial',
    );
  });

  it('ausente → fail', async () => {
    const { byId } = await run(headers({}, ['content-security-policy']));
    assert.equal(byId('csp').status, 'fail');
    assert.equal(byId('csp').evidence, 'Cabeçalho ausente.');
  });

  it('só Report-Only = falha, com a explicação de que não bloqueia', async () => {
    const { byId } = await run(
      headers({ 'content-security-policy-report-only': "script-src 'self'" }, ['content-security-policy']),
    );
    assert.equal(byId('csp').status, 'fail');
    assert.ok(byId('csp').evidence.includes('modo relatório'));
    assert.ok(byId('csp').explanation.includes('Report-Only'));
  });

  it('Report-Only forte não melhora uma CSP fraca aplicada', async () => {
    const { byId } = await run(
      headers({
        'content-security-policy': "script-src 'self' 'unsafe-inline'",
        'content-security-policy-report-only': "script-src 'self'",
      }),
    );
    assert.equal(byId('csp').status, 'partial');
    assert.ok(byId('csp').explanation.includes('Report-Only'));
  });

  it('duas políticas aplicadas (cabeçalhos separados): a mais restritiva decide', async () => {
    assert.equal(
      await statusOf('csp', headers({ 'content-security-policy': ["script-src 'self' 'unsafe-inline'", "script-src 'nonce-q1'"] })),
      'ok',
    );
  });

  it('duas políticas na mesma linha, separadas por vírgula', async () => {
    assert.equal(
      await statusOf('csp', headers({ 'content-security-policy': "script-src 'self' 'unsafe-inline', script-src 'self'" })),
      'ok',
    );
  });

  it('duas políticas fracas continuam parciais', async () => {
    assert.equal(
      await statusOf('csp', headers({ 'content-security-policy': ["script-src *", "script-src 'self' 'unsafe-eval'"] })),
      'partial',
    );
  });

  it('diretiva repetida: vale a primeira', async () => {
    assert.equal(await statusOf('csp', headers({ 'content-security-policy': "script-src 'self'; script-src *" })), 'ok');
    assert.equal(await statusOf('csp', headers({ 'content-security-policy': "script-src *; script-src 'self'" })), 'partial');
  });

  it('script-src tem prioridade sobre default-src', async () => {
    assert.equal(
      await statusOf('csp', headers({ 'content-security-policy': "default-src *; script-src 'self'" })),
      'ok',
    );
    assert.equal(
      await statusOf('csp', headers({ 'content-security-policy': "default-src 'self'; script-src 'unsafe-inline'" })),
      'partial',
    );
  });

  it("palavras-chave em outra caixa ('UNSAFE-INLINE') também contam", async () => {
    assert.equal(await statusOf('csp', headers({ 'content-security-policy': "script-src 'self' 'UNSAFE-INLINE'" })), 'partial');
  });
});

describe('headers: clickjacking (X-Frame-Options / frame-ancestors)', () => {
  const noCsp = (extra: RawHeaders) => headers({ 'content-security-policy': undefined, ...extra });

  const xfo: Array<[string, string | string[] | undefined, CheckStatus]> = [
    ['DENY', 'DENY', 'ok'],
    ['SAMEORIGIN', 'SAMEORIGIN', 'ok'],
    ['deny em minúsculas', 'deny', 'ok'],
    ['valor repetido igual', 'SAMEORIGIN, SAMEORIGIN', 'ok'],
    ['valores conflitantes', 'DENY, SAMEORIGIN', 'fail'],
    ['ALLOW-FROM (obsoleto, ignorado)', 'ALLOW-FROM https://a.com.br', 'fail'],
    ['valor inválido', 'permitir', 'fail'],
    ['ausente', undefined, 'fail'],
  ];
  for (const [name, value, expected] of xfo) {
    it(`X-Frame-Options ${name} → ${expected}`, async () => {
      assert.equal(await statusOf('framing', noCsp({ 'x-frame-options': value })), expected);
    });
  }

  const fa: Array<[string, string, CheckStatus]> = [
    ["'none'", "frame-ancestors 'none'", 'ok'],
    ["'self'", "frame-ancestors 'self'", 'ok'],
    ['origem específica', 'frame-ancestors https://parceiro.com.br', 'ok'],
    ['curinga de subdomínio', 'frame-ancestors https://*.exemplo.com.br', 'ok'],
    ["'self' mais origem", "frame-ancestors 'self' https://parceiro.com.br", 'ok'],
    ["'none' junto de origem viola a gramática: NÃO é restrito", "frame-ancestors 'none' https://parceiro.com.br", 'fail'],
    ["'none' em maiúsculas", "frame-ancestors 'NONE'", 'ok'],
    ["palavra-chave 'unsafe-inline': fora da gramática", "frame-ancestors 'unsafe-inline'", 'fail'],
    ["'unsafe-eval': fora da gramática", "frame-ancestors 'unsafe-eval'", 'fail'],
    ["'strict-dynamic': fora da gramática", "frame-ancestors 'strict-dynamic'", 'fail'],
    ["nonce: fora da gramática", "frame-ancestors 'nonce-abc123'", 'fail'],
    ["hash: fora da gramática", "frame-ancestors 'sha256-AbCdEf=='", 'fail'],
    ["'self' junto de 'unsafe-inline': um token inválido derruba", "frame-ancestors 'self' 'unsafe-inline'", 'fail'],
    ["'self' junto de nonce: um token inválido derruba", "frame-ancestors 'self' 'nonce-x'", 'fail'],
    ["palavra-chave desconhecida", "frame-ancestors 'qualquer-coisa'", 'fail'],
    ["javascript: não é origem", "frame-ancestors javascript:alert(1)", 'fail'],
    ["porta inválida", "frame-ancestors https://exemplo.com.br:abc", 'fail'],
    ["host com porta e caminho válidos", "frame-ancestors https://parceiro.com.br:8443/app", 'ok'],
    ["host sem esquema", "frame-ancestors parceiro.com.br", 'ok'],
    ["*:porta é curinga", "frame-ancestors *:443", 'fail'],
    ['curinga *: NÃO é restrito', 'frame-ancestors *', 'fail'],
    ['https: solto: NÃO é restrito', 'frame-ancestors https:', 'fail'],
    ['http: https: soltos: NÃO é restrito', 'frame-ancestors http: https:', 'fail'],
    ["'self' mais *: NÃO é restrito", "frame-ancestors 'self' *", 'fail'],
    ['https://* : NÃO é restrito', 'frame-ancestors https://*', 'fail'],
    ['data: : NÃO é restrito', 'frame-ancestors data:', 'fail'],
    ['diretiva vazia é inválida (ignorada)', 'frame-ancestors', 'fail'],
  ];
  for (const [name, value, expected] of fa) {
    it(`frame-ancestors ${name} → ${expected}`, async () => {
      assert.equal(await statusOf('framing', noCsp({ 'content-security-policy': `script-src 'self'; ${value}` })), expected);
    });
  }

  it('frame-ancestors só na CSP Report-Only não conta', async () => {
    const { byId } = await run(
      noCsp({ 'content-security-policy-report-only': "frame-ancestors 'none'" }),
    );
    assert.equal(byId('framing').status, 'fail');
    assert.ok(byId('framing').explanation.includes('relatório'));
  });

  it("frame-ancestors com token fora da gramática: a explicação diz que o valor é inválido", async () => {
    const { byId } = await run(noCsp({ 'content-security-policy': "frame-ancestors 'unsafe-inline'" }));
    assert.equal(byId('framing').status, 'fail');
    assert.ok(byId('framing').explanation.includes('não é uma origem válida'), byId('framing').explanation);
    assert.ok(byId('framing').explanation.includes("'unsafe-inline'"));
  });

  it("'none' junto de outra fonte: a explicação aponta o problema de gramática", async () => {
    const { byId } = await run(noCsp({ 'content-security-policy': "frame-ancestors 'none' https://parceiro.com.br" }));
    assert.equal(byId('framing').status, 'fail');
    assert.ok(byId('framing').explanation.includes("'none' junto de outras fontes"), byId('framing').explanation);
  });

  it("frame-ancestors inválido com X-Frame-Options válido: parcial, nunca ok", async () => {
    const { byId } = await run(noCsp({ 'content-security-policy': "frame-ancestors 'nonce-x'", 'x-frame-options': 'DENY' }));
    assert.equal(byId('framing').status, 'partial');
  });

  it("uma política com frame-ancestors restrito vale mesmo que outra tenha token inválido (as duas se aplicam)", async () => {
    assert.equal(
      await statusOf('framing', noCsp({ 'content-security-policy': ["frame-ancestors 'unsafe-inline'", "frame-ancestors 'none'"] })),
      'ok',
    );
  });

  it('frame-ancestors * com X-Frame-Options DENY: parcial (o navegador moderno segue a CSP)', async () => {
    const { byId } = await run(noCsp({ 'content-security-policy': 'frame-ancestors *', 'x-frame-options': 'DENY' }));
    assert.equal(byId('framing').status, 'partial');
  });

  it('frame-ancestors restrito com X-Frame-Options ausente → ok', async () => {
    assert.equal(await statusOf('framing', headers({}, ['x-frame-options'])), 'ok');
  });

  it('frame-ancestors vazio com X-Frame-Options válido → ok (a diretiva inválida é ignorada)', async () => {
    assert.equal(
      await statusOf('framing', noCsp({ 'content-security-policy': 'frame-ancestors', 'x-frame-options': 'SAMEORIGIN' })),
      'ok',
    );
  });

  it('as duas ausentes → falha', async () => {
    const { byId } = await run(noCsp({}));
    assert.equal(byId('framing').status, 'fail');
    assert.equal(byId('framing').evidence, 'Nenhum dos dois cabeçalhos.');
  });
});

describe('headers: nosniff, Referrer-Policy, Permissions-Policy', () => {
  const nosniff: Array<[string, string | undefined, CheckStatus]> = [
    ['nosniff', 'nosniff', 'ok'],
    ['NoSniff', ' NoSniff ', 'ok'],
    ['nosniff repetido', 'nosniff, nosniff', 'ok'],
    ['outro valor', 'sniff', 'fail'],
    ['ausente', undefined, 'fail'],
  ];
  for (const [name, value, expected] of nosniff) {
    it(`X-Content-Type-Options ${name} → ${expected}`, async () => {
      assert.equal(await statusOf('nosniff', headers({ 'x-content-type-options': value })), expected);
    });
  }

  const referrer: Array<[string, string | undefined, CheckStatus]> = [
    ['strict-origin-when-cross-origin', 'strict-origin-when-cross-origin', 'ok'],
    ['strict-origin', 'strict-origin', 'ok'],
    ['same-origin', 'same-origin', 'ok'],
    ['no-referrer', 'no-referrer', 'ok'],
    ['unsafe-url', 'unsafe-url', 'weak'],
    ['no-referrer-when-downgrade', 'no-referrer-when-downgrade', 'weak'],
    ['origin (vaza só a origem)', 'origin', 'partial'],
    ['origin-when-cross-origin', 'origin-when-cross-origin', 'partial'],
    ['lista: vale o último reconhecido (reserva + forte)', 'unsafe-url, strict-origin', 'ok'],
    ['lista: vale o último reconhecido (forte + fraco)', 'no-referrer, unsafe-url', 'weak'],
    ['lista com valor desconhecido por último: vale o anterior', 'strict-origin, valor-novo', 'ok'],
    ['nenhum valor reconhecido', 'banana', 'partial'],
    ['ausente → parcial (o padrão do navegador é razoável)', undefined, 'partial'],
  ];
  for (const [name, value, expected] of referrer) {
    it(`Referrer-Policy ${name} → ${expected}`, async () => {
      assert.equal(await statusOf('referrer', headers({ 'referrer-policy': value })), expected);
    });
  }

  it('Permissions-Policy presente → ok; ausente ou vazio → falha', async () => {
    assert.equal(await statusOf('permissions', headers({ 'permissions-policy': 'camera=()' })), 'ok');
    assert.equal(await statusOf('permissions', headers({ 'permissions-policy': undefined })), 'fail');
    const { byId } = await run(headers({ 'permissions-policy': '  ' }));
    assert.equal(byId('permissions').status, 'fail');
    assert.ok(byId('permissions').evidence.includes('vazio'));
  });
});

describe('headers: cookies', () => {
  const cookies = (...lines: string[]) => headers({ 'set-cookie': lines });

  it('todos com Secure, HttpOnly e SameSite → ok', async () => {
    const { byId } = await run(
      cookies('a=1; Secure; HttpOnly; SameSite=Lax', 'b=2; path=/; secure; httponly; samesite=strict', 'c=3; Secure; HttpOnly; SameSite=None'),
    );
    assert.equal(byId('cookies').status, 'ok');
    assert.ok(byId('cookies').evidence.startsWith('3 cookie(s)'));
  });

  it('sem cookies → não verificado, fora da nota (não é 0 nem 100)', async () => {
    const { byId, output } = await run(headers({}, ['set-cookie']));
    assert.equal(byId('cookies').status, 'not_verified');
    assert.deepEqual(output.notVerified, ['cookies']);
    assert.equal(output.score, 100); // os 90 pontos verificados estão todos OK
  });

  it('lista vazia de Set-Cookie também é "sem cookies"', async () => {
    assert.equal(await statusOf('cookies', headers({ 'set-cookie': [] })), 'not_verified');
  });

  const gaps: Array<[string, string, string]> = [
    ['sem Secure', 'a=1; HttpOnly; SameSite=Lax', 'sem Secure'],
    ['sem HttpOnly', 'a=1; Secure; SameSite=Lax', 'sem HttpOnly'],
    ['sem SameSite', 'a=1; Secure; HttpOnly', 'sem SameSite'],
    ['SameSite com valor inválido', 'a=1; Secure; HttpOnly; SameSite=talvez', 'sem SameSite'],
    ['SameSite vazio', 'a=1; Secure; HttpOnly; SameSite=', 'sem SameSite'],
    ['nenhum atributo', 'a=1', 'sem Secure, HttpOnly, SameSite'],
  ];
  for (const [name, line, expected] of gaps) {
    it(`${name} → parcial`, async () => {
      const { byId } = await run(cookies(line));
      assert.equal(byId('cookies').status, 'partial');
      assert.ok(byId('cookies').evidence.includes(expected), byId('cookies').evidence);
    });
  }

  it('vários Set-Cookie: nenhum se perde, e basta um incompleto para ficar parcial', async () => {
    const { byId } = await run(
      cookies(
        'bom1=x; Secure; HttpOnly; SameSite=Lax',
        'bom2=y; Secure; HttpOnly; SameSite=Strict',
        'ruim=z; Secure; HttpOnly',
        'bom3=w; Secure; HttpOnly; SameSite=Lax',
      ),
    );
    assert.equal(byId('cookies').status, 'partial');
    assert.ok(byId('cookies').evidence.startsWith('1 de 4 cookie(s)'));
    assert.ok(byId('cookies').evidence.includes('ruim (sem SameSite)'));
  });

  it('o último cookie da lista também é avaliado', async () => {
    const { byId } = await run(cookies('a=1; Secure; HttpOnly; SameSite=Lax', 'b=2; Secure; HttpOnly; SameSite=Lax', 'ultimo=3'));
    assert.equal(byId('cookies').status, 'partial');
    assert.ok(byId('cookies').evidence.includes('ultimo'));
  });

  it('nunca expõe o valor do cookie, só o nome', async () => {
    const { output } = await run(cookies('sessao=VALOR-SECRETO-XYZ; HttpOnly', 'outro=OUTRO-SEGREDO'));
    const text = JSON.stringify(output);
    assert.equal(text.includes('VALOR-SECRETO-XYZ'), false);
    assert.equal(text.includes('OUTRO-SEGREDO'), false);
    assert.ok(text.includes('sessao'));
  });

  it('linha sem "nome=valor" é descartada pelo navegador e não conta', async () => {
    assert.equal(await statusOf('cookies', cookies('isto-nao-e-cookie; Secure')), 'not_verified');
    assert.equal(await statusOf('cookies', cookies('=semnome; Secure', 'a=1; Secure; HttpOnly; SameSite=Lax')), 'ok');
  });

  it('muitos cookies incompletos: lista só os primeiros e informa quantos faltam', async () => {
    const lines = Array.from({ length: 12 }, (_, index) => `c${index}=v`);
    const { byId } = await run(cookies(...lines));
    assert.ok(byId('cookies').evidence.startsWith('12 de 12'));
    assert.ok(byId('cookies').evidence.includes('e mais 4'));
  });

  it('Set-Cookie como texto único (sem lista) é tratado como um cookie', async () => {
    assert.equal(await statusOf('cookies', headers({ 'set-cookie': 'a=1; Secure; HttpOnly; SameSite=Lax' })), 'ok');
  });
});

describe('headers: versão do servidor', () => {
  const cases: Array<[string, RawHeaders, CheckStatus]> = [
    ['nginx sem versão', { server: 'nginx' }, 'ok'],
    ['cloudflare', { server: 'cloudflare' }, 'ok'],
    ['ASP.NET sem versão em X-Powered-By', { 'x-powered-by': 'ASP.NET' }, 'ok'],
    ['valor opaco da CDN (ECS (nyb/1D2A))', { server: 'ECS (nyb/1D2A)' }, 'ok'],
    ['nenhum dos dois', { server: undefined }, 'ok'],
    ['nginx/1.18.0', { server: 'nginx/1.18.0' }, 'fail'],
    ['Apache/2.4.41 (Ubuntu)', { server: 'Apache/2.4.41 (Ubuntu)' }, 'fail'],
    ['Microsoft-IIS/10.0', { server: 'Microsoft-IIS/10.0' }, 'fail'],
    ['PHP/7.4 em X-Powered-By', { 'x-powered-by': 'PHP/7.4' }, 'fail'],
    ['PHP/7 (versão sem ponto)', { 'x-powered-by': 'PHP/7' }, 'fail'],
    ['Express 4.17.1 (versão com espaço)', { 'x-powered-by': 'Express 4.17.1' }, 'fail'],
    ['servidor limpo mas X-Powered-By com versão', { server: 'nginx', 'x-powered-by': 'PHP/8.1.2' }, 'fail'],
    ['X-Powered-By repetido, o segundo tem versão', { 'x-powered-by': ['Express', 'PHP/7.4'] }, 'fail'],
  ];
  for (const [name, extra, expected] of cases) {
    it(`${name} → ${expected}`, async () => {
      assert.equal(await statusOf('server_version', headers(extra)), expected);
    });
  }

  it('a evidência mostra o valor real e remove caracteres de controle', async () => {
    const { byId } = await run(headers({ server: 'nginx/1.18.0\u0007\r\ninjetado' }));
    assert.ok(byId('server_version').evidence.includes('nginx/1.18.0'));
    assert.equal(/[\u0000-\u001f]/.test(byId('server_version').evidence), false);
  });

  it('valor gigante é cortado', async () => {
    const { byId } = await run(headers({ server: `nginx/1.18.0 ${'x'.repeat(5000)}` }));
    assert.ok(byId('server_version').evidence.length < 400);
  });
});

describe('headers: informativos (COOP, CORP, WAF/CDN) ficam fora da nota', () => {
  it('COOP e CORP: mostram o valor ou "ausente", e mudar não altera a nota', async () => {
    const base = await run(GOOD);
    const withBoth = await run(headers({ 'cross-origin-opener-policy': 'same-origin', 'cross-origin-resource-policy': 'same-site' }));
    assert.equal(withBoth.byId('coop').evidence, 'same-origin');
    assert.equal(withBoth.byId('corp').evidence, 'same-site');
    assert.equal(base.byId('coop').evidence, 'Cabeçalho ausente.');
    assert.equal(base.output.score, withBoth.output.score);
  });

  const cdn: Array<[string, RawHeaders, string | null]> = [
    ['Cloudflare por cf-ray', { 'cf-ray': '8a1b2c3d4e5f-GRU' }, 'Cloudflare'],
    ['Cloudflare por Server', { server: 'cloudflare' }, 'Cloudflare'],
    ['Akamai por Server', { server: 'AkamaiGHost' }, 'Akamai'],
    ['Akamai por cabeçalho', { 'x-akamai-transformed': '9 - 0 pmb=mRUM,1' }, 'Akamai'],
    ['Fastly por x-fastly-request-id', { 'x-fastly-request-id': 'abc123' }, 'Fastly'],
    ['Fastly por x-served-by', { 'x-served-by': 'cache-gru1234-GRU' }, 'Fastly'],
    ['nenhuma das três', { server: 'nginx' }, null],
  ];
  for (const [name, extra, expected] of cdn) {
    it(`WAF/CDN: ${name}`, async () => {
      const { byId } = await run(headers(extra));
      assert.equal(byId('cdn').status, 'info');
      if (expected) assert.ok(byId('cdn').evidence.startsWith(expected), byId('cdn').evidence);
      else assert.ok(byId('cdn').evidence.includes('não detectadas'));
    });
  }

  it('a detecção de CDN nunca altera a nota', async () => {
    const plain = await run(GOOD);
    const behindCdn = await run(headers({ 'cf-ray': 'x-GRU' }));
    assert.equal(plain.output.score, behindCdn.output.score);
  });
});

describe('headers: resposta analisada (redirecionamento, erro, outro domínio)', () => {
  it('mostra o status e a URL final sem parâmetros', async () => {
    const { byId } = await run(GOOD, { url: `https://www.${D}/inicio?token=SEGREDO#x`, redirects: [`https://www.${D}/inicio?token=SEGREDO`] });
    assert.equal(byId('response').evidence, `HTTP 200 em https://www.${D}/inicio`);
    assert.equal(JSON.stringify(byId('response')).includes('SEGREDO'), false);
    assert.ok(byId('response').explanation.includes('redirecionou 1 vez'));
  });

  it('redirecionamento para outro domínio é avisado', async () => {
    const { byId } = await run(GOOD, { url: 'https://login.outra-empresa.com.br/', redirects: ['https://login.outra-empresa.com.br/'] });
    assert.ok(byId('response').explanation.includes('outro domínio'));
  });

  it('redirecionamento dentro do mesmo domínio registrável não gera o aviso', async () => {
    const { byId } = await run(GOOD, { url: `https://www.${D}/`, redirects: [`https://www.${D}/`] });
    assert.equal(byId('response').explanation.includes('outro domínio'), false);
  });

  it('resposta de erro (403) avisa que pode ser página de firewall, mas ainda avalia os cabeçalhos', async () => {
    const { byId, output } = await run(GOOD, { status: 403 });
    assert.ok(byId('response').explanation.includes('HTTP 403'));
    assert.equal(typeof output.score, 'number');
  });

  it('avisa que o HTML (meta) não é analisado', async () => {
    const { byId } = await run(GOOD);
    assert.ok(byId('response').explanation.includes('conteúdo da página não é pedido'));
  });
});

describe('headers: nota proporcional aos pesos verificados', () => {
  const bare: RawHeaders = {}; // nenhum cabeçalho

  it('nada configurado: tudo falha, exceto os itens com resposta "parcial" ou "ok" por ausência', async () => {
    const { output, byId } = await run(bare);
    // referrer ausente = parcial (5 de 10); versão ausente = ok (5 de 5); cookies = não verificado (fora)
    // pontos = 5 + 5 = 10; pesos verificados = 90 → 11,1 → 11
    assert.equal(byId('hsts').status, 'fail');
    assert.equal(byId('csp').status, 'fail');
    assert.equal(byId('referrer').status, 'partial');
    assert.equal(byId('server_version').status, 'ok');
    assert.equal(byId('cookies').status, 'not_verified');
    assert.equal(output.score, 11);
    assert.equal(output.grade, 'F');
    assert.deepEqual(output.cta, { label: 'Corrigir estes alertas com um especialista', href: '/contato' });
  });

  it('HSTS e nosniff OK, referrer ausente (parcial), resto falha: 35 de 90 verificados = 39', async () => {
    const { output } = await run({
      'strict-transport-security': 'max-age=31536000; includeSubDomains',
      'x-content-type-options': 'nosniff',
      server: 'nginx/1.2.3',
    });
    // hsts 20 + nosniff 10 = 30; referrer ausente partial = 5 → 35 de (100-10 cookies) = 38,9 → 39
    assert.equal(output.score, 39);
    assert.equal(output.grade, 'F');
  });

  it('parcial vale metade, fraco vale 20%: HSTS parcial + referrer fraco', async () => {
    const { output } = await run({
      'strict-transport-security': 'max-age=300',
      'referrer-policy': 'unsafe-url',
      'x-content-type-options': 'nosniff',
      'permissions-policy': 'camera=()',
      'content-security-policy': "script-src 'self'; frame-ancestors 'none'",
      server: 'nginx',
      'set-cookie': ['a=1; Secure; HttpOnly; SameSite=Lax'],
    });
    // hsts 10 + csp 20 + framing 15 + nosniff 10 + referrer 2 + permissions 10 + cookies 10 + versão 5 = 82
    assert.equal(output.score, 82);
    assert.equal(output.grade, 'B');
    assert.deepEqual(output.cta, { label: 'Falar com especialista', href: '/contato' });
  });

  it('limiares do conceito: 90 = A, 75 = B', async () => {
    // tudo ok, menos CSP parcial (-10) = 90
    const a = await run(headers({ 'content-security-policy': "script-src 'self' 'unsafe-inline'; frame-ancestors 'none'" }));
    assert.equal(a.output.score, 90);
    assert.equal(a.output.grade, 'A');
    // CSP parcial (-10), HSTS parcial (-10), referrer ausente parcial (-5) = 75
    const b = await run(
      headers({
        'content-security-policy': "script-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
        'strict-transport-security': 'max-age=300',
      }, ['referrer-policy']),
    );
    assert.equal(b.output.score, 75);
    assert.equal(b.output.grade, 'B');
  });

  it('o resultado passa na conferência do pipeline (formato do contrato)', async () => {
    const clock = { ms: Date.parse('2026-01-01T12:00:00Z') };
    const { deps, counters } = makeDeps(clock, {
      runners: { headers: createHeadersRunner() },
      safeFetch: async (url) => ({
        url,
        status: 200,
        headers: GOOD,
        body: new Uint8Array(),
        truncated: false,
        redirects: [],
      }),
    });
    const response = await post(deps, { target: D }, { tool: 'headers' });
    assert.equal(response.status, 200);
    const result = resultOf(response);
    assert.equal(result.tool, 'headers');
    assert.equal(result.score, 100);
    assert.equal(counters.resolve, 1, 'o pipeline pré-valida o DNS público antes de conectar');
  });
});

describe('headers: falhas, timeout e abort', () => {
  it('falha inesperada ao interpretar UMA verificação vira não verificado, sem derrubar as outras', () => {
    const base = { id: 'x', label: 'Item', weight: 10 };
    const broken = isolated(base, () => {
      throw new Error('formato inesperado');
    });
    assert.equal(broken.status, 'not_verified');
    assert.equal(broken.weight, 10);
    const fine = isolated(base, () => ({ ...base, status: 'ok', evidence: 'v', explanation: 'e' }));
    assert.equal(fine.status, 'ok');
  });

  it('falha de conexão do safeFetch vira o erro correspondente (sem nota inventada)', async () => {
    for (const code of ['target_timeout', 'target_unreachable', 'blocked_destination', 'private_target', 'domain_not_found'] as const) {
      await assert.rejects(
        run(GOOD, {
          fetchImpl: async () => {
            throw new ToolError(code);
          },
        }),
        (error: unknown) => error instanceof ToolError && error.code === code,
        code,
      );
    }
  });

  it('erro inesperado do fetch vira target_unreachable', async () => {
    await assert.rejects(
      run(GOOD, {
        fetchImpl: async () => {
          throw new Error('boom');
        },
      }),
      (error: unknown) => error instanceof ToolError && error.code === 'target_unreachable',
    );
  });

  it('pelo pipeline, 5 s estourados no site = 504 target_timeout', async () => {
    const clock = { ms: 0 };
    const { deps } = makeDeps(clock, {
      runners: { headers: createHeadersRunner() },
      safeFetch: async () => {
        throw new ToolError('target_timeout');
      },
    });
    const response = await post(deps, { target: D }, { tool: 'headers' });
    assert.equal(response.status, 504);
    assert.equal(errorOf(response).code, 'target_timeout');
  });

  it('abort durante a requisição: para na hora, com target_timeout, sem nota', async () => {
    const controller = new AbortController();
    const fetchImpl: ToolContext['fetch'] = (_url, options) =>
      new Promise((_resolve, reject) => {
        // simula o transporte: rejeita ao receber o abort do prazo total
        controller.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        void options;
      });
    const pending = run(GOOD, { controller, fetchImpl });
    pending.catch(() => {});
    setTimeout(() => controller.abort(), 20);
    await assert.rejects(pending, (error: unknown) => error instanceof ToolError && error.code === 'target_timeout');
  });

  it('sinal já abortado quando a resposta chega: não devolve resultado', async () => {
    const controller = new AbortController();
    const fetchImpl: ToolContext['fetch'] = async () => {
      controller.abort();
      return { url: `https://${D}/`, status: 200, headers: GOOD, body: new Uint8Array(), truncated: false, redirects: [] };
    };
    await assert.rejects(
      run(GOOD, { controller, fetchImpl }),
      (error: unknown) => error instanceof ToolError && error.code === 'target_timeout',
    );
  });

  it('prazo total de 12 s pelo pipeline: aborta o sinal do runner e responde 504', async () => {
    const clock = { ms: 0 };
    let seenSignal: AbortSignal | undefined;
    const { deps } = makeDeps(clock, {
      totalTimeoutMs: 60,
      runners: { headers: createHeadersRunner() },
      safeFetch: (_url, options) => {
        seenSignal = options?.signal;
        return new Promise(() => {}); // pendurado
      },
    });
    const response = await post(deps, { target: D }, { tool: 'headers' });
    assert.equal(response.status, 504);
    assert.equal(seenSignal?.aborted, true, 'o sinal chegou ao safeFetch e foi abortado');
  });
});

describe('headers: com o safeFetch real (transporte falso, sem rede)', () => {
  it('pede GET com maxBytes 0, mantém TODOS os Set-Cookie e lê só os cabeçalhos da resposta final', async () => {
    const seen: Array<{ url: string; method: string; maxBytes: number }> = [];
    const safeFetch = createSafeFetch({
      resolve: async () => ['93.184.216.34'],
      transport: async (request) => {
        seen.push({ url: request.url.toString(), method: request.method, maxBytes: request.maxBytes });
        if (request.url.hostname === D) {
          return { status: 301, headers: { location: `https://www.${D}/` }, body: new Uint8Array(), truncated: false };
        }
        return {
          status: 200,
          headers: {
            'set-cookie': ['a=1; Secure; HttpOnly; SameSite=Lax', 'b=2; Secure; HttpOnly; SameSite=Lax', 'c=3'],
            'strict-transport-security': 'max-age=31536000; includeSubDomains',
          },
          body: new TextEncoder().encode('<html>CONTEUDO-NUNCA-LIDO</html>'),
          truncated: false,
        };
      },
    });
    const context: ToolContext = {
      tool: 'headers',
      target: D,
      registrableDomain: D,
      addresses: [],
      fetch: safeFetch,
      signal: new AbortController().signal,
      now: () => new Date(0),
    };
    const output = await createHeadersRunner()(context);
    assert.deepEqual(
      seen.map((call) => [call.url, call.method, call.maxBytes]),
      [
        [`https://${D}/`, 'GET', 0],
        [`https://www.${D}/`, 'GET', 0],
      ],
    );
    const cookies = output.checks.find((item) => item.id === 'cookies');
    assert.equal(cookies?.status, 'partial');
    assert.ok(cookies?.evidence.startsWith('1 de 3 cookie(s)'), cookies?.evidence);
    assert.equal(JSON.stringify(output).includes('CONTEUDO-NUNCA-LIDO'), false);
    assert.equal(output.checks.find((item) => item.id === 'hsts')?.status, 'ok');
  });

  it('IP privado no destino: erro do safeFetch, nenhuma verificação inventada', async () => {
    const safeFetch = createSafeFetch({
      resolve: async () => ['10.0.0.5'],
      transport: async () => {
        throw new Error('não deveria conectar');
      },
    });
    const context: ToolContext = {
      tool: 'headers',
      target: D,
      registrableDomain: D,
      addresses: [],
      fetch: safeFetch,
      signal: new AbortController().signal,
      now: () => new Date(0),
    };
    await assert.rejects(createHeadersRunner()(context), (error: unknown) => error instanceof ToolError && error.code === 'private_target');
  });
});

describe('headers: fluxo ao vivo (onCheck)', () => {
  it('anuncia as verificações na ordem avaliada, só depois da resposta, e sem repetir ids', async () => {
    const seen: ToolCheck[] = [];
    const { output } = await run({ 'x-content-type-options': 'nosniff' }, { onCheck: (check) => seen.push(check) });
    assert.deepEqual(seen.map((check) => check.id), output.checks.map((check) => check.id));
    assert.equal(new Set(seen.map((check) => check.id)).size, seen.length);
  });

  it('se a conexão falha, nada é anunciado', async () => {
    const seen: ToolCheck[] = [];
    await assert.rejects(
      run({}, {
        onCheck: (check) => seen.push(check),
        fetchImpl: async () => {
          throw new Error('falha de rede');
        },
      }),
    );
    assert.deepEqual(seen, []);
  });
});
