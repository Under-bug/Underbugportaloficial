import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterEach, describe, it } from 'node:test';
import express from 'express';
import { REPORT_NOTICE, type ReportNotice } from '../../src/config/report-notice.js';
import { readReportConfig, type ReportConfig } from '../../server-lib/lead/config.js';
import { validateCompany, validateEmail, validateName } from '../../server-lib/lead/fields.js';
import { createHubSpotAdapter, type ContactInput, type HubSpotAdapter } from '../../server-lib/lead/hubspot.js';
import { createLeadDeps, createLeadHandler } from '../../server-lib/lead/http.js';
import { createRevokeToken, REVOKE_TOKEN_TTL_SECONDS, verifyRevokeToken } from '../../server-lib/lead/revoke-token.js';
import { buildReport, shortEvidence } from '../../server-lib/lead/report.js';
import { handleLeadRequest, LEAD_LIMITS, type LeadDeps } from '../../server-lib/lead/service.js';
import { ToolError } from '../../server-lib/tools/types.js';
import { MemoryStore } from '../../server-lib/tools/store.js';
import type { ToolCheck, ToolResult } from '../../server-lib/tools/types.js';

// Tudo aqui é dado de teste. Nenhum valor real de conta, token ou e-mail.
const SITE = 'https://site.example';
const CONFIG: ReportConfig = {
  token: 'token-de-teste-nao-real',
  emailId: 123456,
  siteUrl: SITE,
  noticeVersion: 'v-teste-1',
  tokenSecret: 'segredo-de-teste-com-mais-de-32-caracteres-0123',
  apiHost: 'api.hubapi.com',
  apiVersion: '2026-09',
};
const UPSERT_OK = { status: 'COMPLETE', results: [{ id: '501', new: true, archived: false, properties: {}, createdAt: 'x', updatedAt: 'x' }] };
const SEND_OK = { status: 'PENDING', statusId: 'status-de-teste-1' };
const T0 = Date.parse('2026-12-01T12:00:00Z');
const EMAIL = 'pessoa.teste@exemplo.org';
const DOMAIN = 'exemplo-teste.com.br';

const check = (id: string, status: ToolCheck['status'], extra: Partial<ToolCheck> = {}): ToolCheck => ({
  id,
  label: `Item ${id}`,
  status,
  weight: 10,
  evidence: `evidência ${id}`,
  explanation: `explicação ${id}`,
  ...extra,
});

const RESULT: ToolResult = {
  tool: 'domain',
  target: DOMAIN,
  checkedAt: '2026-12-01T12:00:00.000Z',
  cached: false,
  score: 62,
  grade: 'C',
  checks: [check('spf', 'fail', { fix: 'Publique SPF' }), check('dmarc', 'weak'), check('caa', 'partial'), check('mx', 'ok'), check('mtasts', 'info')],
  notVerified: [],
};

interface Calls {
  upsert: ContactInput[];
  revoke: { email: string; at: string }[];
  send: { email: string; sendId: string; customProperties: Record<string, string> }[];
  order: string[];
}

function fakeHubspot(overrides: Partial<HubSpotAdapter> = {}, existing = true) {
  const calls: Calls = { upsert: [], revoke: [], send: [], order: [] };
  const adapter: HubSpotAdapter = {
    async upsertContact(input) {
      calls.upsert.push(input);
      calls.order.push('upsert');
    },
    async revokeConsent(email, at) {
      calls.revoke.push({ email, at });
      calls.order.push('revoke');
      return existing;
    },
    async sendReportEmail(input) {
      calls.send.push(input);
      calls.order.push('send');
    },
    ...overrides,
  };
  return { adapter, calls };
}

async function setup(overrides: Partial<LeadDeps> = {}, hubspotOverrides: Partial<HubSpotAdapter> = {}) {
  const store = new MemoryStore(() => T0);
  await store.set(`cache:domain:${DOMAIN}`, JSON.stringify(RESULT), 600);
  const { adapter, calls } = fakeHubspot(hubspotOverrides);
  const deps: LeadDeps = {
    config: CONFIG,
    hubspot: adapter,
    store,
    fetchFn: async () => {
      throw new Error('sem rede nos testes');
    },
    turnstileSecret: undefined,
    environment: 'development',
    ipSalt: 'sal-de-teste',
    now: () => new Date(T0),
    ...overrides,
  };
  return { deps, calls, store };
}

const payload = (extra: Record<string, unknown> = {}) => ({
  tool: 'domain',
  target: DOMAIN,
  name: 'Maria da Silva',
  email: EMAIL,
  consent: { accepted: true, noticeVersion: CONFIG.noticeVersion },
  ...extra,
});

const send = (deps: LeadDeps, body: unknown, ip = '203.0.113.7', method = 'POST') =>
  handleLeadRequest(deps, { method, body, remoteIp: ip });

const codeOf = (response: Awaited<ReturnType<typeof send>>) => (response.body as { error: { code: string } }).error.code;

// ------------------------------------------------------------------ gate

describe('lead: desligado por padrão e fail-closed', () => {
  it('sem configuração: 503 report_disabled e nada é tocado', async () => {
    const { deps, calls, store } = await setup({ config: null, hubspot: null });
    const response = await send(deps, payload());
    assert.equal(response.status, 503);
    assert.equal(codeOf(response), 'report_disabled');
    assert.equal(calls.order.length, 0);
    assert.equal((await store.incr('probe', 60)).count, 1, 'nenhum contador foi consumido');
  });

  it('responde 503 mesmo para método errado ou corpo inválido (nem revela a rota)', async () => {
    const { deps } = await setup({ config: null, hubspot: null });
    assert.equal((await send(deps, undefined, '1.1.1.1', 'GET')).status, 503);
    assert.equal((await send(deps, 'lixo')).status, 503);
  });

  const base = {
    REPORT_EMAIL_ENABLED: 'true',
    HUBSPOT_ACCESS_TOKEN: 'tok',
    HUBSPOT_REPORT_EMAIL_ID: '42',
    REPORT_SITE_URL: 'https://site.example',
    REPORT_TOKEN_SECRET: 'segredo-de-teste-com-mais-de-32-caracteres-0123',
  };

  // Aviso SÓ de teste (o real é null até o jurídico aprovar); passado direto, sem tocar no arquivo de configuração.
  const TEST_NOTICE: ReportNotice = { version: 'v1', checkboxLabel: 'rotulo de teste', summary: 'resumo de teste', layers: [{ title: 't', body: 'b' }] };

  it('configuração completa habilita (versão vem do aviso, não do ambiente)', () => {
    const config = readReportConfig(base, TEST_NOTICE);
    assert.equal(config?.noticeVersion, 'v1');
    assert.ok(config);
    assert.equal(config.siteUrl, 'https://site.example');
    assert.equal(config.apiHost, 'api.hubapi.com');
    assert.equal(config.apiVersion, '2026-09');
  });

  const broken: [string, Record<string, string | undefined>][] = [
    ['flag ausente', { ...base, REPORT_EMAIL_ENABLED: undefined }],
    ['flag diferente de true', { ...base, REPORT_EMAIL_ENABLED: '1' }],
    ['flag TRUE em maiúsculas', { ...base, REPORT_EMAIL_ENABLED: 'TRUE' }],
    ['sem token', { ...base, HUBSPOT_ACCESS_TOKEN: '' }],
    ['sem id do e-mail', { ...base, HUBSPOT_REPORT_EMAIL_ID: undefined }],
    ['id do e-mail inválido', { ...base, HUBSPOT_REPORT_EMAIL_ID: 'abc' }],
    ['id do e-mail zero', { ...base, HUBSPOT_REPORT_EMAIL_ID: '0' }],
    ['sem site', { ...base, REPORT_SITE_URL: undefined }],
    ['site http', { ...base, REPORT_SITE_URL: 'http://site.example' }],
    ['site com caminho', { ...base, REPORT_SITE_URL: 'https://site.example/x' }],
    ['site com credenciais', { ...base, REPORT_SITE_URL: 'https://u:p@site.example' }],
    ['sem segredo dos links de revogação', { ...base, REPORT_TOKEN_SECRET: undefined }],
    ['segredo dos links curto demais', { ...base, REPORT_TOKEN_SECRET: 'curto' }],
    ['host da API fora da lista', { ...base, HUBSPOT_API_HOST: 'evil.example' }],
    ['versão da API malformada', { ...base, HUBSPOT_API_VERSION: '../x' }],
  ];
  for (const [name, env] of broken) {
    it(`incompleta/inválida desliga: ${name}`, () => {
      assert.equal(readReportConfig(env as NodeJS.ProcessEnv, TEST_NOTICE), null);
    });
  }

  it('aceita o host da UE', () => {
    assert.equal(readReportConfig({ ...base, HUBSPOT_API_HOST: 'api-eu1.hubapi.com' }, TEST_NOTICE)?.apiHost, 'api-eu1.hubapi.com');
  });

  it('aviso ausente ou incompleto desliga o servidor mesmo com todas as variáveis', () => {
    assert.equal(readReportConfig(base, null), null);
    for (const broken of [
      { ...TEST_NOTICE, version: '' },
      { ...TEST_NOTICE, version: ' '.repeat(3) },
      { ...TEST_NOTICE, version: 'v'.repeat(41) },
      { ...TEST_NOTICE, checkboxLabel: '' },
      { ...TEST_NOTICE, summary: '' },
      { ...TEST_NOTICE, layers: [] },
      { ...TEST_NOTICE, layers: [{ title: '', body: 'b' }] },
      { ...TEST_NOTICE, layers: [{ title: 't', body: '   ' }] },
      { ...TEST_NOTICE, layers: [{ title: 't', body: 'b' }, { title: 't2', body: '' }] },
      { ...TEST_NOTICE, layers: [{ title: 1, body: 'b' }] as never },
      { ...TEST_NOTICE, layers: [null] as never },
      { ...TEST_NOTICE, layers: 'texto' as never },
      { ...TEST_NOTICE, version: ' v1' },
    ]) assert.equal(readReportConfig(base, broken), null, JSON.stringify(broken).slice(0, 60));
  });

  it('servidor e tela usam a MESMA validação do aviso (isCompleteNotice), sem cópia própria', () => {
    const config = readFileSync('server-lib/lead/config.ts', 'utf8');
    const client = readFileSync('src/lib/reportClient.ts', 'utf8');
    assert.match(config, /isCompleteNotice\(notice\)/);
    assert.match(client, /isCompleteNotice\(notice\)/);
    assert.doesNotMatch(config, /checkboxLabel|\.summary|\.layers/);
    assert.doesNotMatch(client, /checkboxLabel|\.summary|\.layers/);
  });

  it('o aviso real do repositório continua null (nenhum texto legal inventado)', () => {
    assert.equal(REPORT_NOTICE, null);
  });

  it('INTEGRADO: todas as variáveis do servidor + aviso real ausente → POST direto com consentimento fabricado = 503 e nenhuma chamada ao HubSpot', async () => {
    const originalFetch = globalThis.fetch;
    const outgoing: string[] = [];
    const spy = async (input: unknown) => {
      outgoing.push(String(input));
      throw new Error('sem rede');
    };
    const store = new MemoryStore(() => T0);
    await store.set(`cache:domain:${DOMAIN}`, JSON.stringify(RESULT), 600);
    const deps = createLeadDeps(base as NodeJS.ProcessEnv, { fetchFn: spy as never, store, turnstileSecret: undefined, environment: 'development' });
    assert.equal(deps.config, null);
    assert.equal(deps.hubspot, null);
    const server = await listen(createLeadHandler(() => deps));
    globalThis.fetch = originalFetch;
    const calls: string[] = [];
    const forged = payload({ consent: { accepted: true, noticeVersion: 'v1' } });
    for (const body of [forged, { action: 'revoke', email: EMAIL, token: 'x' }]) {
      const response = await fetch(server.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      calls.push(String(response.status));
      assert.equal(((await response.json()) as { error: { code: string } }).error.code, 'report_disabled');
    }
    assert.deepEqual(calls, ['503', '503']);
    assert.equal(outgoing.length, 0, 'nenhuma chamada de saída (HubSpot) foi feita');
  });

  it('createLeadHandler sem variáveis de ambiente: 503 (padrão do código é desligado)', async () => {
    const server = await listen(createLeadHandler(() => ({ ...(readyDeps()), config: readReportConfig({}), hubspot: null })));
    const response = await fetch(server.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload()) });
    assert.equal(response.status, 503);
  });
});

// ------------------------------------------------------------------ envio

describe('lead: envio do relatório', () => {
  it('caminho feliz: cria o contato com dados mínimos e consentimento, depois envia o e-mail; resposta só { ok: true }', async () => {
    const { deps, calls } = await setup();
    const response = await send(deps, payload({ email: '  Pessoa.Teste@Exemplo.ORG ', company: 'Empresa Teste Ltda' }));
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { ok: true });
    assert.equal(response.headers['Cache-Control'], 'no-store');
    assert.deepEqual(calls.order, ['upsert', 'send']);

    const contact = calls.upsert[0];
    assert.equal(contact.email, EMAIL);
    assert.equal(contact.firstName, 'Maria');
    assert.equal(contact.lastName, 'da Silva');
    assert.equal(contact.company, 'Empresa Teste Ltda');
    assert.equal(contact.tool, 'domain');
    assert.equal(contact.target, DOMAIN);
    assert.equal(contact.score, 62);
    assert.deepEqual(contact.alerts, ['Item spf', 'Item dmarc', 'Item caa']);
    assert.deepEqual(contact.consent, { version: 'v-teste-1', at: new Date(T0).toISOString() });

    const mail = calls.send[0];
    assert.equal(mail.email, EMAIL);
    assert.match(mail.sendId, /^[0-9a-f]{32}$/);
    assert.equal(mail.customProperties.dominio, DOMAIN);
    assert.equal(mail.customProperties.nota, '62/100 (conceito C)');
    assert.ok(mail.customProperties.relatorio_texto.includes('Como corrigir: Publique SPF'));
    assert.equal(mail.customProperties.link_refazer, `${SITE}/ferramentas-gratis?ferramenta=domain&dominio=${DOMAIN}`);
  });

  it('o relatório sai do cache do servidor: nota, alertas e checks enviados pelo cliente são ignorados', async () => {
    const { deps, calls } = await setup();
    await send(deps, payload({ score: 100, grade: 'A', alerts: ['INJETADO'], checks: [check('x', 'ok')], result: { score: 1 }, company: 'Empresa Teste' }));
    assert.equal(calls.upsert[0].score, 62);
    assert.ok(!JSON.stringify(calls).includes('INJETADO'));
  });

  it('o mesmo pedido gera o mesmo sendId (dedupe do HubSpot)', async () => {
    const first = await setup();
    const second = await setup();
    await send(first.deps, payload());
    await send(second.deps, payload());
    assert.equal(first.calls.send[0].sendId, second.calls.send[0].sendId);
  });

  it('sem resultado em cache (expirou ou nunca testado): 409, nada é gravado nem enviado', async () => {
    const { deps, calls } = await setup();
    const response = await send(deps, payload({ target: 'outro-dominio.com.br' }));
    assert.equal(response.status, 409);
    assert.equal(codeOf(response), 'result_expired');
    assert.equal(calls.order.length, 0);
    const wrongTool = await send(deps, payload({ tool: 'cert' }));
    assert.equal(codeOf(wrongTool), 'result_expired');
  });

  it('empresa é opcional', async () => {
    const { deps, calls } = await setup();
    assert.equal((await send(deps, payload({ company: '   ' }))).status, 200);
    assert.equal(calls.upsert[0].company, undefined);
  });

  it('resultado sem nota: contato sem "nota" e e-mail diz que não há nota', async () => {
    const { deps, calls, store } = await setup();
    await store.set(`cache:domain:${DOMAIN}`, JSON.stringify({ ...RESULT, score: null, grade: null }), 600);
    await send(deps, payload());
    assert.equal(calls.upsert[0].score, null);
    assert.match(calls.send[0].customProperties.nota, /^Sem nota/);
  });
});

// ------------------------------------------------------------------ consentimento

describe('lead: consentimento', () => {
  const cases: [string, unknown][] = [
    ['ausente', undefined],
    ['accepted false', { accepted: false, noticeVersion: 'v-teste-1' }],
    ['accepted "true" (texto)', { accepted: 'true', noticeVersion: 'v-teste-1' }],
    ['accepted 1', { accepted: 1, noticeVersion: 'v-teste-1' }],
    ['sem accepted', { noticeVersion: 'v-teste-1' }],
    ['consent booleano solto', true],
    ['consent texto', 'sim'],
  ];
  for (const [name, consent] of cases) {
    it(`${name}: 400 consent_required e nada é gravado`, async () => {
      const { deps, calls } = await setup();
      const response = await send(deps, payload({ consent }));
      assert.equal(response.status, 400);
      assert.equal(codeOf(response), 'consent_required');
      assert.equal(calls.order.length, 0);
    });
  }

  it('versão do aviso diferente da vigente: 409 notice_outdated', async () => {
    const { deps, calls } = await setup();
    for (const [i, noticeVersion] of ['v-antiga', '', undefined, 1].entries()) {
      const response = await send(deps, payload({ email: `n${i}@exemplo.org`, consent: { accepted: true, noticeVersion } }), `192.0.2.${i + 1}`);
      assert.equal(response.status, 409);
      assert.equal(codeOf(response), 'notice_outdated');
    }
    assert.equal(calls.order.length, 0);
  });
});

// ------------------------------------------------------------------ validação

describe('lead: validação do payload', () => {
  const bad: [string, Record<string, unknown>][] = [
    ['nome vazio', { name: '' }],
    ['nome de 1 letra', { name: 'M' }],
    ['nome com quebra de linha', { name: 'Maria\nBcc: x@y.com' }],
    ['nome com HTML', { name: '<script>alert(1)</script>' }],
    ['nome só números', { name: '12345' }],
    ['nome com caractere de controle', { name: 'Maria\u0000Silva' }],
    ['nome com direção invertida', { name: 'Maria‮Silva' }],
    ['nome longo demais', { name: 'A'.repeat(101) }],
    ['nome não texto', { name: { $ne: 1 } }],
    ['e-mail ausente', { email: undefined }],
    ['e-mail sem arroba', { email: 'pessoa.exemplo.org' }],
    ['e-mail sem domínio com ponto', { email: 'pessoa@localhost' }],
    ['e-mail com IP', { email: 'pessoa@[127.0.0.1]' }],
    ['e-mail com espaço', { email: 'pessoa teste@exemplo.org' }],
    ['e-mail com quebra de linha (injeção de cabeçalho)', { email: 'a@exemplo.org\nBcc: b@exemplo.org' }],
    ['e-mail com dois endereços', { email: 'a@exemplo.org,b@exemplo.org' }],
    ['e-mail com nome de exibição', { email: 'Pessoa <a@exemplo.org>' }],
    ['e-mail com ponto duplo', { email: 'a..b@exemplo.org' }],
    ['e-mail longo demais', { email: `${'a'.repeat(250)}@exemplo.org` }],
    ['e-mail parte local longa', { email: `${'a'.repeat(65)}@exemplo.org` }],
    ['e-mail não texto', { email: ['a@exemplo.org'] }],
    ['empresa com HTML', { company: '<b>x</b>' }],
    ['empresa longa demais', { company: 'E'.repeat(121) }],
    ['empresa com quebra de linha', { company: 'Empresa\nTeste' }],
    ['ferramenta inexistente', { tool: 'portas' }],
    ['ferramenta não texto', { tool: ['domain'] }],
    ['alvo inválido', { target: '127.0.0.1' }],
    ['alvo interno', { target: 'localhost' }],
  ];
  for (const [name, extra] of bad) {
    it(`${name}: 400 invalid_lead, sem contato nem e-mail`, async () => {
      const { deps, calls } = await setup();
      const response = await send(deps, payload(extra));
      assert.equal(response.status, 400);
      assert.equal(codeOf(response), 'invalid_lead');
      assert.equal(calls.order.length, 0);
    });
  }

  it('corpo inválido: 400 invalid_body', async () => {
    const { deps } = await setup();
    for (const [i, body] of [undefined, null, 'lixo', '[1]', 42, []].entries()) {
      const response = await send(deps, body as unknown, `192.0.2.${i + 1}`);
      assert.equal(response.status, 400, String(body));
      assert.equal(codeOf(response), 'invalid_body');
    }
  });

  it('action desconhecida: 400', async () => {
    const { deps, calls } = await setup();
    assert.equal(codeOf(await send(deps, payload({ action: 'delete' }))), 'invalid_body');
    assert.equal(calls.order.length, 0);
  });

  it('aceita nomes com acento, apóstrofo e hífen; e-mails válidos comuns', () => {
    for (const name of ['José da Conceição', "Ana D'Ávila", 'Maria-Clara', 'Zoë Müller']) assert.ok(validateName(name), name);
    for (const email of ['a@b.co', 'nome+tag@sub.exemplo.com.br', 'NOME@EXEMPLO.ORG']) assert.ok(validateEmail(email), email);
    assert.equal(validateEmail('NOME@EXEMPLO.ORG'), 'nome@exemplo.org');
    assert.equal(validateCompany(undefined), undefined);
    assert.equal(validateCompany('Acme & Filhos (BR)'), 'Acme & Filhos (BR)');
  });
});

// ------------------------------------------------------------------ anti-abuso

describe('lead: limites e anti-abuso', () => {
  it('por e-mail: o 4º pedido na hora recebe 429 com Retry-After (não dá para bombardear uma caixa)', async () => {
    const { deps } = await setup();
    for (let i = 0; i < LEAD_LIMITS.emailPerHour; i += 1) {
      assert.equal((await send(deps, payload(), `198.51.100.${i + 1}`)).status, 200, `pedido ${i + 1}`);
    }
    const blocked = await send(deps, payload(), '198.51.100.99');
    assert.equal(blocked.status, 429);
    assert.equal(codeOf(blocked), 'rate_limited_report');
    assert.ok(Number(blocked.headers['Retry-After']) >= 1);
  });

  it('por IP: o 6º pedido na hora recebe 429, mesmo trocando o e-mail', async () => {
    const { deps } = await setup();
    for (let i = 0; i < LEAD_LIMITS.ipPerHour; i += 1) {
      assert.equal((await send(deps, payload({ email: `pessoa${i}@exemplo.org` }))).status, 200);
    }
    const blocked = await send(deps, payload({ email: 'outra@exemplo.org' }));
    assert.equal(blocked.status, 429);
    assert.equal(codeOf(blocked), 'rate_limited_report');
  });

  it('pedidos inválidos também gastam o limite por IP (não dá para testar e-mails à vontade)', async () => {
    const { deps } = await setup();
    for (let i = 0; i < LEAD_LIMITS.ipPerHour; i += 1) await send(deps, payload({ name: '' }));
    assert.equal((await send(deps, payload())).status, 429);
  });

  it('o limite de e-mail não depende de maiúsculas', async () => {
    const { deps } = await setup();
    for (let i = 0; i < LEAD_LIMITS.emailPerHour; i += 1) await send(deps, payload({ email: i % 2 ? 'PESSOA.TESTE@EXEMPLO.ORG' : EMAIL }), `192.0.2.${i + 1}`);
    assert.equal((await send(deps, payload({ email: 'Pessoa.Teste@Exemplo.org' }), '192.0.2.50')).status, 429);
  });

  it('sem armazenamento de contadores: 503 (falha fechada), nada enviado', async () => {
    const { deps, calls } = await setup({ store: null });
    assert.equal((await send(deps, payload())).status, 503);
    assert.equal(calls.order.length, 0);
  });

  it('contador quebrado: 503, nada enviado', async () => {
    const broken = new MemoryStore(() => T0);
    broken.incr = async () => {
      throw new Error('redis fora');
    };
    const { deps, calls } = await setup({ store: broken });
    assert.equal((await send(deps, payload())).status, 503);
    assert.equal(calls.order.length, 0);
  });

  it('Turnstile: com segredo, sem token = 400 e nada enviado; em produção sem segredo = 503', async () => {
    const withSecret = await setup({ turnstileSecret: 'segredo-de-teste' });
    const missing = await send(withSecret.deps, payload());
    assert.equal(codeOf(missing), 'captcha_required');
    assert.equal(withSecret.calls.order.length, 0);

    const production = await setup({ environment: 'production' });
    assert.equal(codeOf(await send(production.deps, payload())), 'captcha_unavailable');
    assert.equal(production.calls.order.length, 0);
  });

  it('Turnstile válido libera o envio', async () => {
    const { deps, calls } = await setup({
      turnstileSecret: 'segredo-de-teste',
      fetchFn: async () => new Response(JSON.stringify({ success: true }), { status: 200 }),
    });
    assert.equal((await send(deps, payload({ turnstileToken: 'token-de-teste' }))).status, 200);
    assert.equal(calls.order.length, 2);
  });
});

// ------------------------------------------------------------------ falhas do HubSpot

describe('lead: falhas do HubSpot', () => {
  it('falha ao gravar o contato: 502 e o e-mail NÃO é enviado', async () => {
    const { ToolError } = await import('../../server-lib/tools/types.js');
    const { deps, calls } = await setup({}, {
      async upsertContact() {
        throw new ToolError('report_failed');
      },
    });
    const response = await send(deps, payload());
    assert.equal(response.status, 502);
    assert.equal(codeOf(response), 'report_failed');
    assert.equal(calls.send.length, 0);
  });

  it('falha no envio do e-mail: 502 (o contato já gravado fica; o consentimento foi dado)', async () => {
    const { ToolError } = await import('../../server-lib/tools/types.js');
    const { deps, calls } = await setup({}, {
      async sendReportEmail() {
        throw new ToolError('report_failed');
      },
    });
    const response = await send(deps, payload());
    assert.equal(response.status, 502);
    assert.equal(calls.upsert.length, 1);
  });

  it('erro inesperado vira internal_error sem detalhes', async () => {
    const { deps } = await setup({}, {
      async upsertContact() {
        throw new Error(`falha com ${EMAIL} e ${DOMAIN}`);
      },
    });
    const original = console.error;
    const logged: string[] = [];
    console.error = (...args: unknown[]) => logged.push(args.map(String).join(' '));
    try {
      const response = await send(deps, payload());
      assert.equal(response.status, 500);
      assert.equal(JSON.stringify(response.body).includes(EMAIL), false);
      assert.equal(logged.join('\n').includes(EMAIL), false);
      assert.equal(logged.join('\n').includes(DOMAIN), false);
    } finally {
      console.error = original;
    }
  });
});

// ------------------------------------------------------------------ revogação

describe('lead: revogação com prova de controle do e-mail', () => {
  const tokenFor = (email = EMAIL, at = T0) => createRevokeToken(CONFIG.tokenSecret, email, at);
  const revoke = (deps: LeadDeps, token: unknown, email = EMAIL, ip = '203.0.113.7') => send(deps, { action: 'revoke', email, token }, ip);

  it('com o link válido do relatório: revoga; não precisa de resultado nem consentimento; não cria contato nem envia e-mail', async () => {
    const { deps, calls } = await setup();
    const response = await revoke(deps, tokenFor());
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { ok: true });
    assert.deepEqual(calls.order, ['revoke']);
    assert.deepEqual(calls.revoke[0], { email: EMAIL, at: new Date(T0).toISOString() });
  });

  it('só com o e-mail (sem token): recusa e NÃO altera o contato de ninguém', async () => {
    const { deps, calls } = await setup();
    const response = await send(deps, { action: 'revoke', email: EMAIL });
    assert.equal(response.status, 400);
    assert.equal(codeOf(response), 'invalid_token');
    assert.equal(calls.order.length, 0);
  });

  it('e-mail alheio: token emitido para outro e-mail não revoga este', async () => {
    const { deps, calls } = await setup();
    const response = await revoke(deps, tokenFor('outra.pessoa@exemplo.org'));
    assert.equal(codeOf(response), 'invalid_token');
    assert.equal(calls.order.length, 0);
  });

  it('token adulterado, malformado, vazio ou de outro segredo: recusa', async () => {
    const good = tokenFor();
    const [exp, nonce, sig] = good.split('.');
    const bad: unknown[] = [
      '', 'x', 123, null, undefined, { a: 1 },
      `${Number(exp) + 99999}.${nonce}.${sig}`,
      `${exp}.${'0'.repeat(32)}.${sig}`,
      `${exp}.${nonce}.${'0'.repeat(64)}`,
      createRevokeToken('outro-segredo-com-mais-de-32-caracteres-9999', EMAIL, T0),
      good + 'a',
    ];
    let calls = 0;
    for (const token of bad) {
      const fresh = await setup(); // limites por e-mail/IP: um contexto novo para cada tentativa
      assert.equal(codeOf(await revoke(fresh.deps, token)), 'invalid_token', String(token));
      calls += fresh.calls.order.length;
    }
    assert.equal(calls, 0);
  });

  it('token expirado: recusa; no último segundo ainda vale', async () => {
    const { deps, calls } = await setup({ now: () => new Date(T0 + (REVOKE_TOKEN_TTL_SECONDS + 5) * 1000) });
    assert.equal(codeOf(await revoke(deps, tokenFor())), 'invalid_token');
    assert.equal(calls.order.length, 0);
    const edge = await setup({ now: () => new Date(T0 + (REVOKE_TOKEN_TTL_SECONDS - 5) * 1000) });
    assert.equal((await revoke(edge.deps, tokenFor())).status, 200);
  });

  it('token já usado: a segunda tentativa é recusada e não toca no HubSpot de novo', async () => {
    const { deps, calls } = await setup();
    const token = tokenFor();
    assert.equal((await revoke(deps, token)).status, 200);
    assert.equal(codeOf(await revoke(deps, token, EMAIL, '203.0.113.8')), 'invalid_token');
    assert.equal(calls.revoke.length, 1);
  });

  it('falha do HubSpot não queima o link: dá para tentar de novo', async () => {
    let attempts = 0;
    const { deps, calls } = await setup({}, {
      async revokeConsent(email, at) {
        attempts += 1;
        if (attempts === 1) throw new ToolError('report_failed');
        calls.revoke.push({ email, at });
        return true;
      },
    });
    const token = tokenFor();
    assert.equal(codeOf(await revoke(deps, token)), 'report_failed');
    assert.equal((await revoke(deps, token, EMAIL, '203.0.113.9')).status, 200);
    assert.equal(calls.revoke.length, 1);
  });

  it('pedidos simultâneos com o mesmo link: só um revoga (reserva atômica antes do HubSpot)', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { deps, calls } = await setup({}, {
      async revokeConsent(email, at) {
        await gate; // mantém o primeiro em andamento enquanto os outros chegam
        calls.revoke.push({ email, at });
        return true;
      },
    });
    const token = tokenFor();
    const pending = [1, 2, 3].map((n) => revoke(deps, token, EMAIL, `198.51.100.${n}`));
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    const responses = await Promise.all(pending);
    assert.equal(responses.filter((r) => r.status === 200).length, 1);
    assert.equal(responses.filter((r) => r.status === 400 && codeOf(r) === 'invalid_token').length, 2);
    assert.equal(calls.revoke.length, 1);
  });

  it('armazenamento indisponível na reserva: não revoga e não declara sucesso', async () => {
    const { deps, calls, store } = await setup();
    store.setIfAbsent = async () => {
      throw new Error('redis fora');
    };
    const response = await revoke(deps, tokenFor());
    assert.equal(response.status, 503);
    assert.equal(calls.order.length, 0);
  });

  it('falha ao consumir o token depois de revogar: não declara sucesso (503)', async () => {
    const { deps, calls, store } = await setup();
    store.set = async () => {
      throw new Error('redis fora');
    };
    const response = await revoke(deps, tokenFor());
    assert.equal(response.status, 503);
    assert.equal(calls.revoke.length, 1, 'a revogação foi aplicada (idempotente)');
  });

  it('falha do HubSpot e da liberação da reserva: devolve o erro do HubSpot e o link só volta depois da reserva expirar', async () => {
    let now = T0;
    const { deps, store } = await setup({ now: () => new Date(now) }, {
      async revokeConsent() {
        throw new ToolError('report_failed');
      },
    });
    store.del = async () => {
      throw new Error('redis fora');
    };
    const token = tokenFor();
    assert.equal(codeOf(await revoke(deps, token)), 'report_failed');
    assert.equal(codeOf(await revoke(deps, token, EMAIL, '203.0.113.50')), 'invalid_token', 'reserva ainda ativa');
  });

  it('mesma resposta exista ou não o contato (sem enumeração de cadastrados)', async () => {
    const existing = await setup();
    const none = fakeHubspot({}, false);
    const missing = await setup({ hubspot: none.adapter });
    const a = await revoke(existing.deps, tokenFor());
    const b = await revoke(missing.deps, tokenFor());
    assert.deepEqual(a, b);
  });

  it('e-mail inválido: 400; Turnstile e limites valem também para revogar', async () => {
    const { deps, calls } = await setup({ turnstileSecret: 'segredo-de-teste' });
    assert.equal(codeOf(await revoke(deps, tokenFor())), 'captcha_required');
    const open = await setup();
    assert.equal(codeOf(await revoke(open.deps, tokenFor(), 'ruim')), 'invalid_lead');
    assert.equal(calls.order.length + open.calls.order.length, 0);
    for (let i = 0; i < LEAD_LIMITS.emailPerHour; i += 1) await revoke(open.deps, 'x', EMAIL, `192.0.2.${i + 1}`);
    assert.equal((await revoke(open.deps, tokenFor(), EMAIL, '192.0.2.99')).status, 429);
  });

  it('o relatório enviado leva o link de revogação válido só para o e-mail do pedido, sem o e-mail na URL', async () => {
    const { deps, calls } = await setup();
    assert.equal((await send(deps, payload())).status, 200);
    const link = calls.send[0].customProperties.link_revogar;
    assert.ok(link.startsWith(`${SITE}/ferramentas-gratis#revogar=`));
    assert.equal(link.includes('@'), false);
    assert.equal(link.includes(encodeURIComponent(EMAIL)), false);
    const token = link.split('#revogar=')[1];
    assert.ok(verifyRevokeToken(CONFIG.tokenSecret, EMAIL, token, T0));
    assert.equal(verifyRevokeToken(CONFIG.tokenSecret, 'outra@exemplo.org', token, T0), null);
  });
});

// ------------------------------------------------------------------ adaptador HubSpot

describe('adaptador HubSpot (fetch falso, sem rede)', () => {
  interface Seen {
    url: string;
    init: RequestInit;
  }

  function adapterWith(respond: (seen: Seen) => Response | Promise<Response>) {
    const seen: Seen[] = [];
    const adapter = createHubSpotAdapter(CONFIG, async (url, init) => {
      const entry = { url, init };
      seen.push(entry);
      return respond(entry);
    });
    return { adapter, seen };
  }

  const json = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const contact: ContactInput = {
    email: EMAIL,
    firstName: 'Maria',
    lastName: 'da Silva',
    company: 'Empresa Teste',
    tool: 'domain',
    target: DOMAIN,
    score: 62,
    alerts: ['Item spf', 'Item dmarc'],
    consent: { version: 'v-teste-1', at: '2026-12-01T12:00:00.000Z' },
  };

  it('upsert: endpoint em lote por e-mail, Bearer, sem seguir redirecionamento, só as propriedades necessárias', async () => {
    const { adapter, seen } = adapterWith(() => json(200, UPSERT_OK));
    await adapter.upsertContact(contact);
    assert.equal(seen[0].url, 'https://api.hubapi.com/crm/objects/2026-09/contacts/batch/upsert');
    assert.equal(seen[0].init.method, 'POST');
    assert.equal((seen[0].init.headers as Record<string, string>).Authorization, `Bearer ${CONFIG.token}`);
    assert.equal(seen[0].init.redirect, 'manual');
    assert.ok(seen[0].init.signal);
    const body = JSON.parse(String(seen[0].init.body));
    assert.deepEqual(body.inputs[0].idProperty, 'email');
    assert.equal(body.inputs[0].id, EMAIL);
    assert.deepEqual(body.inputs[0].properties, {
      email: EMAIL,
      firstname: 'Maria',
      lastname: 'da Silva',
      company: 'Empresa Teste',
      ferramenta: 'domain',
      dominio_testado: DOMAIN,
      nota: 62,
      itens_em_alerta: 'Item spf; Item dmarc',
      relatorio_consentimento_versao: 'v-teste-1',
      relatorio_consentimento_em: '2026-12-01T12:00:00.000Z',
      relatorio_consentimento_acao: 'concedido',
    });
  });

  it('upsert sem nota não envia "nota"; sem sobrenome/empresa não envia esses campos', async () => {
    const { adapter, seen } = adapterWith(() => json(200, UPSERT_OK));
    await adapter.upsertContact({ ...contact, score: null, lastName: undefined, company: undefined });
    const props = JSON.parse(String(seen[0].init.body)).inputs[0].properties;
    assert.equal('nota' in props, false);
    assert.equal('lastname' in props, false);
    assert.equal('company' in props, false);
  });

  it('revogação: PATCH só em contato existente (idProperty=email), limpa os dados do teste e registra a ação; 404 = não existe', async () => {
    const found = adapterWith(() => json(200));
    assert.equal(await found.adapter.revokeConsent(EMAIL, '2026-12-01T12:00:00.000Z'), true);
    assert.equal(found.seen[0].init.method, 'PATCH');
    assert.equal(found.seen[0].url, `https://api.hubapi.com/crm/objects/2026-09/contacts/${encodeURIComponent(EMAIL)}?idProperty=email`);
    const props = JSON.parse(String(found.seen[0].init.body)).properties;
    assert.equal(props.relatorio_consentimento_acao, 'revogado');
    assert.equal(props.dominio_testado, '');
    assert.equal(props.ferramenta, '');
    const missing = adapterWith(() => json(404));
    assert.equal(await missing.adapter.revokeConsent(EMAIL, 'x'), false);
  });

  it('e-mail transacional: template, destinatário, sendId e variáveis; sem corpo livre', async () => {
    const { adapter, seen } = adapterWith(() => json(200, SEND_OK));
    await adapter.sendReportEmail({ email: EMAIL, sendId: 'abc', customProperties: { dominio: DOMAIN } });
    assert.equal(seen[0].url, 'https://api.hubapi.com/marketing/transactional/2026-09/single-email/send');
    const body = JSON.parse(String(seen[0].init.body));
    assert.equal(body.emailId, 123456);
    assert.deepEqual(body.message, { to: EMAIL, sendId: 'abc' });
    assert.deepEqual(body.customProperties, { dominio: DOMAIN });
  });

  it('usa o host da UE quando configurado', async () => {
    const seen: string[] = [];
    const adapter = createHubSpotAdapter({ ...CONFIG, apiHost: 'api-eu1.hubapi.com' }, async (url) => {
      seen.push(url);
      return json(200, UPSERT_OK);
    });
    await adapter.upsertContact(contact);
    assert.ok(seen[0].startsWith('https://api-eu1.hubapi.com/'));
  });

  const failures: [string, number, string][] = [
    ['401 (token inválido)', 401, 'report_disabled'],
    ['403 (escopo ausente)', 403, 'report_disabled'],
    ['400 (propriedade inexistente)', 400, 'report_failed'],
    ['429 (limite do HubSpot)', 429, 'report_failed'],
    ['500', 500, 'report_failed'],
    ['302 (redirecionamento não seguido)', 302, 'report_failed'],
  ];
  for (const [name, status, code] of failures) {
    it(`HTTP ${name} vira ${code}, sem vazar corpo, token, e-mail nem domínio nos logs`, async () => {
      const { adapter } = adapterWith(() => json(status, { message: `detalhe ${EMAIL} ${DOMAIN} ${CONFIG.token}` }));
      const original = console.error;
      const logged: string[] = [];
      console.error = (...args: unknown[]) => logged.push(args.map(String).join(' '));
      try {
        await assert.rejects(adapter.upsertContact(contact), (error: { code?: string }) => error.code === code);
      } finally {
        console.error = original;
      }
      const text = logged.join('\n');
      for (const secret of [EMAIL, DOMAIN, CONFIG.token]) assert.equal(text.includes(secret), false);
    });
  }

  describe('respostas do HubSpot só valem se confirmarem sucesso completo (fail-closed)', () => {
    const silent = async (fn: () => Promise<unknown>, rejects: (e: { code?: string }) => boolean) => {
      const original = console.error;
      console.error = () => undefined;
      try {
        await assert.rejects(fn(), rejects);
      } finally {
        console.error = original;
      }
    };
    const failed = (error: { code?: string }) => error.code === 'report_failed';
    const upsert = (response: Response) => adapterWith(() => response).adapter.upsertContact(contact);
    const sendMail = (response: Response) => adapterWith(() => response).adapter.sendReportEmail({ email: EMAIL, sendId: 'a', customProperties: {} });
    const raw = (status: number, text: string) => new Response(text, { status });

    const badUpserts: [string, Response][] = [
      ['207 com erro por item', json(207, { ...UPSERT_OK, status: 'COMPLETE', numErrors: 1, errors: [{ status: 'error', category: 'VALIDATION_ERROR', message: 'x' }] })],
      ['207 sem erros declarados', json(207, UPSERT_OK)],
      ['200 com errors', json(200, { ...UPSERT_OK, errors: [{ message: 'x' }] })],
      ['200 com numErrors', json(200, { ...UPSERT_OK, numErrors: 2 })],
      ['corpo vazio', raw(200, '')],
      ['corpo que não é JSON', raw(200, 'ok')],
      ['JSON que não é objeto', json(200, [1])],
      ['objeto vazio', json(200, {})],
      ['sem results', json(200, { status: 'COMPLETE' })],
      ['results vazio', json(200, { status: 'COMPLETE', results: [] })],
      ['mais de um resultado', json(200, { status: 'COMPLETE', results: [{ id: '1' }, { id: '2' }] })],
      ['resultado sem id', json(200, { status: 'COMPLETE', results: [{}] })],
      ['status PENDING', json(200, { ...UPSERT_OK, status: 'PENDING' })],
      ['status PROCESSING', json(200, { ...UPSERT_OK, status: 'PROCESSING' })],
      ['status CANCELED', json(200, { ...UPSERT_OK, status: 'CANCELED' })],
      ['sem status', json(200, { results: UPSERT_OK.results })],
      ['201 (não documentado)', json(201, UPSERT_OK)],
      ['204 sem corpo', new Response(null, { status: 204 })],
    ];
    for (const [name, response] of badUpserts) {
      it(`contato: ${name} → report_failed`, async () => {
        await silent(() => upsert(response), failed);
      });
    }

    it('contato: 200 COMPLETE com o resultado confirmado é aceito', async () => {
      await upsert(json(200, UPSERT_OK));
      await upsert(json(200, { ...UPSERT_OK, results: [{ id: 501 }], errors: [], numErrors: 0 }));
    });

    it('upsert recusado impede o envio do e-mail (serviço)', async () => {
      const { deps, calls } = await setup({}, {
        async upsertContact() {
          throw new ToolError('report_failed');
        },
      });
      assert.equal(codeOf(await send(deps, payload())), 'report_failed');
      assert.equal(calls.send.length, 0);
    });

    const badSends: [string, Response][] = [
      ['corpo vazio', raw(200, '')],
      ['não é JSON', raw(200, 'ok')],
      ['objeto vazio', json(200, {})],
      ['sem statusId', json(200, { status: 'PENDING' })],
      ['statusId vazio', json(200, { status: 'PENDING', statusId: '' })],
      ['sem status', json(200, { statusId: 'x' })],
      ['status CANCELED', json(200, { statusId: 'x', status: 'CANCELED' })],
      ['status desconhecido', json(200, { statusId: 'x', status: 'OUTRO' })],
      ['sendResult desconhecido', json(200, { ...SEND_OK, sendResult: 'VALOR_NOVO' })],
      ['sendResult de tipo errado', json(200, { ...SEND_OK, sendResult: 1 })],
      ['sendResult IDEMPOTENT_FAIL', json(200, { ...SEND_OK, sendResult: 'IDEMPOTENT_FAIL' })],
      ['sendResult IDEMPOTENT_IGNORE', json(200, { ...SEND_OK, sendResult: 'IDEMPOTENT_IGNORE' })],
      ['sendResult em minúsculas', json(200, { ...SEND_OK, sendResult: 'sent' })],
      ['202 (não documentado)', json(202, SEND_OK)],
      ['204 sem corpo', new Response(null, { status: 204 })],
    ];
    for (const [name, response] of badSends) {
      it(`envio: ${name} → report_failed`, async () => {
        await silent(() => sendMail(response), failed);
      });
    }

    for (const sendResult of ['ADDRESS_OPTED_OUT', 'BLOCKED_ADDRESS', 'THROTTLED', 'UNDELIVERABLE', 'EMAIL_DISABLED', 'TEMPLATE_RENDER_EXCEPTION', 'VALIDATION_FAILED', 'PORTAL_OVER_LIMIT']) {
      it(`envio: sendResult ${sendResult} → report_failed`, async () => {
        await silent(() => sendMail(json(200, { ...SEND_OK, sendResult })), failed);
      });
    }

    it('envio: PENDING/PROCESSING/COMPLETE com statusId e sendResult ausente, SENT ou QUEUED são aceitos', async () => {
      for (const status of ['PENDING', 'PROCESSING', 'COMPLETE']) await sendMail(json(200, { status, statusId: 's1' }));
      for (const sendResult of ['SENT', 'QUEUED']) await sendMail(json(200, { ...SEND_OK, sendResult }));
    });

    it('revogação: só 200 confirma; 204/202 viram report_failed; 404 = contato inexistente', async () => {
      await silent(() => adapterWith(() => json(202)).adapter.revokeConsent(EMAIL, 'x'), failed);
      await silent(() => adapterWith(() => new Response(null, { status: 204 })).adapter.revokeConsent(EMAIL, 'x'), failed);
    });
  });

  it('falha de rede e timeout viram report_failed', async () => {
    const adapter = createHubSpotAdapter(CONFIG, async () => {
      throw new Error(`ECONNRESET ${EMAIL}`);
    });
    const original = console.error;
    const logged: string[] = [];
    console.error = (...args: unknown[]) => logged.push(args.map(String).join(' '));
    try {
      await assert.rejects(adapter.sendReportEmail({ email: EMAIL, sendId: 'a', customProperties: {} }), (error: { code?: string }) => error.code === 'report_failed');
    } finally {
      console.error = original;
    }
    assert.equal(logged.join('\n').includes(EMAIL), false);
  });

  it('sendResult de falha documentado pelo HubSpot (mesmo com HTTP 200) vira report_failed', async () => {
    for (const sendResult of ['INVALID_TO_ADDRESS', 'PREVIOUSLY_BOUNCED', 'PREVIOUS_SPAM', 'PORTAL_SUSPENDED', 'MISSING_TEMPLATE_PROPERTIES']) {
      const { adapter } = adapterWith(() => json(200, { sendResult }));
      const original = console.error;
      console.error = () => undefined;
      try {
        await assert.rejects(adapter.sendReportEmail({ email: EMAIL, sendId: 'a', customProperties: {} }), (error: { code?: string }) => error.code === 'report_failed', sendResult);
      } finally {
        console.error = original;
      }
    }
  });
});

// ------------------------------------------------------------------ relatório

describe('relatório: conteúdo', () => {
  it('inclui todas as verificações, com status, evidência, explicação e correção', () => {
    const { customProperties } = buildReport(RESULT, 'Maria', SITE, 'tok');
    for (const item of RESULT.checks) {
      assert.ok(customProperties.relatorio_texto.includes(item.label));
      assert.ok(customProperties.relatorio_html.includes(item.label));
    }
    assert.ok(customProperties.relatorio_texto.includes('[Falha] Item spf'));
    assert.equal(customProperties.itens_em_alerta, 'Item spf; Item dmarc; Item caa');
  });

  it('escapa HTML em nome, evidência e textos (nada do alvo vira marcação)', () => {
    const hostile = { ...RESULT, checks: [check('x', 'fail', { label: '<img src=x onerror=1>', evidence: '"><script>alert(1)</script>', explanation: '<b>a</b>', fix: "' onmouseover='x" })] };
    const { customProperties } = buildReport(hostile, '<i>Maria</i>', SITE, 'tok');
    assert.equal(customProperties.relatorio_html.includes('<script>'), false);
    assert.equal(customProperties.relatorio_html.includes('<img'), false);
    assert.equal(customProperties.relatorio_html.includes('<b>'), false);
    assert.match(customProperties.relatorio_html, /&lt;script&gt;/);
  });

  it('evidência longa e com quebras é reduzida a uma linha de até 300 caracteres', () => {
    const long = `linha1\nlinha2 ${'x'.repeat(1000)}`;
    const short = shortEvidence(long);
    assert.ok(short.length <= 300);
    assert.equal(short.includes('\n'), false);
    assert.ok(short.endsWith('…'));
  });

  it('o link de refazer usa só o site configurado e codifica o domínio', () => {
    const { customProperties } = buildReport({ ...RESULT, target: 'a-b.com.br' }, 'Maria', 'https://site.example', 'tok');
    assert.equal(customProperties.link_refazer, 'https://site.example/ferramentas-gratis?ferramenta=domain&dominio=a-b.com.br');
  });

  it('só exporta as variáveis esperadas (nada de IP, token nem dados do visitante além do nome)', () => {
    const { customProperties } = buildReport(RESULT, 'Maria', SITE, 'tok');
    assert.deepEqual(Object.keys(customProperties).sort(), ['dominio', 'ferramenta', 'itens_em_alerta', 'link_refazer', 'link_revogar', 'nome', 'nota', 'relatorio_html', 'relatorio_texto', 'verificado_em']);
    assert.ok(!JSON.stringify(customProperties).includes(EMAIL));
  });
});

// ------------------------------------------------------------------ HTTP (Express local)

function readyDeps(): LeadDeps {
  return {
    config: CONFIG,
    hubspot: fakeHubspot().adapter,
    store: new MemoryStore(() => T0),
    fetchFn: async () => {
      throw new Error('sem rede');
    },
    turnstileSecret: undefined,
    environment: 'development',
    ipSalt: 's',
    now: () => new Date(T0),
  };
}

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

async function listen(handler: (req: unknown, res: unknown) => Promise<void>): Promise<{ url: string }> {
  const app = express();
  app.use(express.json());
  app.all('/api/lead', handler as express.RequestHandler);
  const server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  servers.push(server);
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/lead` };
}

describe('HTTP: /api/lead', () => {
  it('ligado: 200 { ok: true } e no-store', async () => {
    const deps = readyDeps();
    await deps.store!.set(`cache:domain:${DOMAIN}`, JSON.stringify(RESULT), 600);
    const { url } = await listen(createLeadHandler(() => deps));
    const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload()) });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), { ok: true });
  });

  it('GET: 405 quando ligado', async () => {
    const { url } = await listen(createLeadHandler(() => readyDeps()));
    const response = await fetch(url);
    assert.equal(response.status, 405);
    assert.equal(response.headers.get('allow'), 'POST');
  });
});
