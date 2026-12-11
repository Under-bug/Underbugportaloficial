import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { REPORT_NOTICE, type ReportNotice } from '../../src/config/report-notice.js';
import { isReportUiEnabled, parsePrefill, parseRevokeToken, requestReport, revokeReport, usableNotice } from '../../src/lib/reportClient.js';

/** TEXTO DE TESTE: não é aviso real nem texto jurídico. */
const NOTICE: ReportNotice = {
  version: 'v-teste-1',
  checkboxLabel: 'rótulo de teste',
  summary: 'resumo de teste',
  layers: [{ title: 'camada de teste', body: 'corpo de teste' }],
};

interface Call {
  url: string;
  init: RequestInit;
}

function fakeFetch(status: number, body: unknown, calls: Call[] = []): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  }) as unknown as typeof fetch;
}

const base = { tool: 'domain' as const, target: 'exemplo.com.br', name: 'Maria da Silva', email: 'Maria@Exemplo.org', notice: NOTICE, consent: true };

describe('relatório por e-mail: gate da tela (desligado por padrão)', () => {
  it('nenhum texto jurídico é publicado neste código: o aviso aprovado ainda não existe', () => {
    assert.equal(REPORT_NOTICE, null, 'só preencha REPORT_NOTICE com texto aprovado pelo jurídico, em PR próprio');
  });

  it('flag desligada, ausente ou diferente de "true" desliga mesmo com aviso', () => {
    for (const flag of [undefined, '', 'false', '1', 'TRUE', 'yes', true, 1, null]) {
      assert.equal(isReportUiEnabled(flag, NOTICE), false, String(flag));
    }
  });

  it('flag "true" sem aviso aprovado continua desligada (fail-closed)', () => {
    assert.equal(isReportUiEnabled('true', null), false);
  });

  it('flag "true" com aviso completo liga', () => {
    assert.equal(isReportUiEnabled('true', NOTICE), true);
  });

  it('aviso incompleto não é utilizável', () => {
    assert.equal(usableNotice({ ...NOTICE, version: '' }), false);
    assert.equal(usableNotice({ ...NOTICE, version: 'x'.repeat(41) }), false);
    assert.equal(usableNotice({ ...NOTICE, checkboxLabel: '  ' }), false);
    assert.equal(usableNotice({ ...NOTICE, summary: '' }), false);
    assert.equal(usableNotice({ ...NOTICE, layers: undefined as unknown as [] }), false);
    assert.equal(usableNotice({ ...NOTICE, layers: [] }), false);
    assert.equal(usableNotice({ ...NOTICE, layers: [{ title: '', body: 'b' }] }), false);
    assert.equal(usableNotice({ ...NOTICE, layers: [{ title: 't', body: ' ' }] }), false);
    assert.equal(usableNotice({ ...NOTICE, layers: [NOTICE.layers[0], { title: 't', body: '' }] }), false);
    assert.equal(usableNotice({ ...NOTICE, version: ' v1' }), false);
    assert.equal(isReportUiEnabled('true', { ...NOTICE, layers: [] }), false);
    assert.equal(usableNotice(null), false);
  });
});

describe('requestReport', () => {
  it('envia só os campos necessários, com consentimento e versão do aviso; e-mail normalizado; sem turnstile quando não há', async () => {
    const calls: Call[] = [];
    const outcome = await requestReport({ ...base, company: 'Empresa Teste', fetchFn: fakeFetch(200, { ok: true }, calls) });
    assert.deepEqual(outcome, { ok: true });
    assert.equal(calls[0].url, '/api/lead');
    assert.equal(calls[0].init.method, 'POST');
    assert.deepEqual(JSON.parse(String(calls[0].init.body)), {
      tool: 'domain',
      target: 'exemplo.com.br',
      name: 'Maria da Silva',
      email: 'maria@exemplo.org',
      company: 'Empresa Teste',
      consent: { accepted: true, noticeVersion: 'v-teste-1' },
    });
  });

  it('inclui o token do Turnstile quando existe; omite empresa vazia', async () => {
    const calls: Call[] = [];
    await requestReport({ ...base, company: '  ', turnstileToken: 'tok', fetchFn: fakeFetch(200, { ok: true }, calls) });
    const sent = JSON.parse(String(calls[0].init.body));
    assert.equal(sent.turnstileToken, 'tok');
    assert.equal('company' in sent, false);
  });

  it('nunca envia sem o consentimento marcado, nem com valor que não seja true', async () => {
    for (const consent of [false, undefined, 'true', 1, null]) {
      const calls: Call[] = [];
      const outcome = await requestReport({ ...base, consent: consent as boolean, fetchFn: fakeFetch(200, { ok: true }, calls) });
      assert.equal(calls.length, 0);
      assert.ok('error' in outcome && outcome.error.code === 'consent_required');
    }
  });

  it('campos inválidos não chegam ao servidor', async () => {
    const cases: Record<string, string>[] = [{ name: '' }, { name: '<b>x</b>' }, { email: 'sem-arroba' }, { email: 'a@b' }, { company: '<x>' }];
    for (const extra of cases) {
      const calls: Call[] = [];
      const outcome = await requestReport({ ...base, ...extra, fetchFn: fakeFetch(200, { ok: true }, calls) });
      assert.equal(calls.length, 0, JSON.stringify(extra));
      assert.ok('error' in outcome && outcome.error.code === 'invalid_lead');
      assert.ok(outcome.error.message.length > 0);
    }
  });

  it('usa a mensagem e o código do servidor; 429 traz retryAfterSeconds', async () => {
    const limited = await requestReport({
      ...base,
      fetchFn: fakeFetch(429, { error: { code: 'rate_limited_report', message: 'Você pediu relatórios demais.', retryAfterSeconds: 90 } }),
    });
    assert.ok('error' in limited);
    assert.equal(limited.error.status, 429);
    assert.equal(limited.error.retryAfterSeconds, 90);
    const expired = await requestReport({ ...base, fetchFn: fakeFetch(409, { error: { code: 'result_expired', message: 'O resultado deste teste expirou.' } }) });
    assert.ok('error' in expired);
    assert.equal(expired.error.code, 'result_expired');
    const disabled = await requestReport({ ...base, fetchFn: fakeFetch(503, { error: { code: 'report_disabled', message: 'indisponível' } }) });
    assert.ok('error' in disabled);
    assert.equal(disabled.error.status, 503);
  });

  it('falha de rede, corpo ilegível e 200 sem { ok: true } viram erro (nunca "enviado")', async () => {
    const network = await requestReport({
      ...base,
      fetchFn: (async () => {
        throw new TypeError('Failed to fetch');
      }) as unknown as typeof fetch,
    });
    assert.ok('error' in network && network.error.code === 'network_error');
    for (const body of ['<html>', {}, { ok: false }, { ok: 'true' }, [] as unknown]) {
      const outcome = await requestReport({ ...base, fetchFn: fakeFetch(200, body as object | string) });
      assert.ok('error' in outcome && outcome.error.code === 'invalid_response', JSON.stringify(body));
    }
  });

  it('abortar devolve "aborted"', async () => {
    const controller = new AbortController();
    const fetchFn = ((_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(new DOMException('a', 'AbortError'))))) as unknown as typeof fetch;
    const pending = requestReport({ ...base, fetchFn, signal: controller.signal });
    controller.abort();
    const outcome = await pending;
    assert.ok('error' in outcome && outcome.error.code === 'aborted');
  });
});

const TOKEN = `${'1'.repeat(10)}.${'a'.repeat(32)}.${'b'.repeat(64)}`;

describe('revokeReport', () => {
  it('envia action, e-mail normalizado e o token do link', async () => {
    const calls: Call[] = [];
    const outcome = await revokeReport({ email: ' Maria@Exemplo.org ', token: TOKEN, fetchFn: fakeFetch(200, { ok: true }, calls) });
    assert.deepEqual(outcome, { ok: true });
    assert.deepEqual(JSON.parse(String(calls[0].init.body)), { action: 'revoke', email: 'maria@exemplo.org', token: TOKEN });
  });

  it('e-mail inválido não chega ao servidor', async () => {
    const calls: Call[] = [];
    const outcome = await revokeReport({ email: 'x', token: TOKEN, fetchFn: fakeFetch(200, { ok: true }, calls) });
    assert.equal(calls.length, 0);
    assert.ok('error' in outcome);
  });
});

describe('token do link de revogação', () => {
  it('aceita só o formato emitido pelo servidor', () => {
    assert.equal(parseRevokeToken(`#revogar=${TOKEN}`), TOKEN);
    for (const search of ['', '#revogar=', '#revogar=abc', `#revogar=${TOKEN}x`, `#revogar=${TOKEN.toUpperCase()}`, '#revogar=<script>', `?revogar=${TOKEN}`]) {
      assert.equal(parseRevokeToken(search), null, search);
    }
  });
});

describe('pré-preenchimento do link "refazer"', () => {
  it('aceita ferramenta e domínio válidos', () => {
    assert.deepEqual(parsePrefill('?ferramenta=cert&dominio=exemplo.com.br'), { tool: 'cert', target: 'exemplo.com.br' });
  });
  it('recusa ferramenta desconhecida, domínio ausente, longo ou com caracteres fora do padrão', () => {
    for (const search of [
      '',
      '?ferramenta=portas&dominio=a.com',
      '?ferramenta=domain',
      `?ferramenta=domain&dominio=${'a'.repeat(254)}`,
      '?ferramenta=domain&dominio=<script>',
      '?ferramenta=domain&dominio=a.com/../x',
      '?ferramenta=domain&dominio=a.com%0Ab',
      '?ferramenta=domain&dominio=http://a.com',
    ]) {
      assert.equal(parsePrefill(search), null, search);
    }
  });
});

describe('tela: o relatório nunca sai sozinho', () => {
  const read = (path: string) => readFileSync(path, 'utf8');

  it('a revogação só aparece com o gate ligado e o token do link; só envia no submit, sempre com o token', () => {
    const view = read('src/views/FerramentasView.tsx');
    assert.match(view, /!ENABLED_NOTICE\) return null;/);
    assert.match(view, /revokeToken && <ReportRevokePanel token=\{revokeToken\}/);
    const panel = read('src/components/ReportRevokePanel.tsx');
    assert.equal((panel.match(/revokeReport\(/g) ?? []).length, 1);
    assert.match(panel, /revokeReport\(\{ email, token,/);
    assert.match(view, /parseRevokeToken\(window\.location\.hash\)/);
    assert.match(view, /history\.replaceState/, 'o token sai da barra de endereço logo após a leitura');
    assert.match(panel, /async function submit\(/);
    assert.doesNotMatch(panel, /useEffect\([^)]*revokeReport/);
  });

  it('a página só monta o formulário com o gate ligado e só dentro do painel de resultado concluído', () => {
    const view = read('src/views/FerramentasView.tsx');
    assert.match(view, /isReportUiEnabled\(import\.meta\.env\.VITE_REPORT_EMAIL_ENABLED, REPORT_NOTICE\)/);
    assert.match(view, /ENABLED_NOTICE \? \(/);
    assert.doesNotMatch(view, /requestReport|revokeReport/, 'a página não envia nada por conta própria');
  });

  it('o formulário: consentimento começa desmarcado e o envio só roda no submit', () => {
    const form = read('src/components/ReportRequestForm.tsx');
    assert.match(form, /useState\(false\)/);
    assert.equal((form.match(/requestReport\(/g) ?? []).length, 1);
    assert.match(form, /async function submit\(/);
    assert.match(form, /disabled=\{sending \|\| blocked \|\| !consent\}/);
    assert.doesNotMatch(form, /revokeReport|Revogar autorização/, 'a revogação sem prova de controle não existe mais no formulário');
    assert.doesNotMatch(form, /useEffect\([^)]*requestReport/);
  });

  it('o aviso exibido vem inteiro de report-notice.ts (a tela não escreve texto legal)', () => {
    const form = read('src/components/ReportRequestForm.tsx');
    assert.match(form, /notice\.summary/);
    assert.match(form, /notice\.checkboxLabel/);
    assert.match(form, /notice\.layers/);
    assert.doesNotMatch(form, /LGPD|consinto|aceito os termos|dados pessoais/i);
  });
});
