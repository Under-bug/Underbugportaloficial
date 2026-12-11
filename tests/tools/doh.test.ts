import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createDohClient, DohError, DEFAULT_PROVIDERS, txtValue, type DohFetch } from '../../server-lib/tools/doh.js';
import { a, key, makeFakeDoh, txt, type Mode, type Provider, type Zone } from './dns-fake.js';

const zone: Zone = {
  [key('exemplo.com.br', 'A')]: { answers: [a('93.184.216.34')] },
  [key('nao-existe.com.br', 'A')]: { rcode: 3 },
  [key('exemplo.com.br', 'TXT')]: { answers: [txt('v=spf1 ', '-all')] },
  [key('exemplo.com.br', 'DS')]: { ad: true, answers: [{ type: 43, data: '1 13 2 AB' }] },
};

const live = () => new AbortController().signal;

function client(behavior: (provider: Provider) => Mode, options: { checkTimeoutMs?: number; primaryShare?: number } = {}) {
  const fake = makeFakeDoh(zone, (provider) => behavior(provider));
  return { fake, query: createDohClient({ fetchFn: fake.fetchFn, checkTimeoutMs: 400, primaryShare: 0.5, ...options }) };
}

describe('DoH: consulta e leitura da resposta', () => {
  it('usa o Cloudflare (1.1.1.1) primeiro, com Accept dns-json, e lê a resposta', async () => {
    const { fake, query } = client(() => 'ok');
    const response = await query('exemplo.com.br', 'A', live());
    assert.equal(response.provider, 'cloudflare');
    assert.equal(response.rcode, 0);
    assert.deepEqual(response.answers.map((answer) => answer.data), ['93.184.216.34']);
    assert.equal(fake.calls.length, 1);
    assert.equal(fake.calls[0].url, 'https://1.1.1.1/dns-query?name=exemplo.com.br&type=A');
    assert.equal(fake.calls[0].accept, 'application/dns-json');
  });

  it('pede DNSSEC (do=1) só quando solicitado e devolve o flag AD', async () => {
    const { fake, query } = client(() => 'ok');
    const response = await query('exemplo.com.br', 'DS', live(), { dnssec: true });
    assert.equal(response.ad, true);
    assert.equal(fake.calls[0].dnssec, true);
    await query('exemplo.com.br', 'A', live());
    assert.equal(fake.calls[1].dnssec, false);
  });

  it('NXDOMAIN é resposta definitiva: não consulta a reserva', async () => {
    const { fake, query } = client(() => 'ok');
    const response = await query('nao-existe.com.br', 'A', live());
    assert.equal(response.rcode, 3);
    assert.equal(fake.calls.length, 1);
  });

  it('codifica o nome na URL', async () => {
    const { fake, query } = client(() => 'ok');
    await query('a b&c=d.exemplo.com.br', 'A', live());
    assert.ok(fake.calls[0].url.includes('name=a%20b%26c%3Dd.exemplo.com.br'));
  });

  it('só fala com os dois endpoints fixos', () => {
    assert.deepEqual(DEFAULT_PROVIDERS.map((provider) => new URL(provider.endpoint).hostname), ['1.1.1.1', '8.8.8.8']);
  });
});

describe('DoH: reserva (fallback) para o Google', () => {
  for (const mode of ['network', 'http500', 'badjson', 'servfail', 'hang'] as const) {
    it(`Cloudflare com ${mode}: responde pelo Google (8.8.8.8)`, async () => {
      const { fake, query } = client((provider) => (provider === 'cloudflare' ? mode : 'ok'));
      const response = await query('exemplo.com.br', 'A', live());
      assert.equal(response.provider, 'google');
      assert.deepEqual(
        fake.calls.map((call) => call.provider),
        ['cloudflare', 'google'],
      );
      assert.equal(fake.calls[1].url, 'https://8.8.8.8/resolve?name=exemplo.com.br&type=A');
    });
  }

  it('os dois provedores falham: DohError "unavailable"', async () => {
    const { fake, query } = client(() => 'http500');
    await assert.rejects(query('exemplo.com.br', 'A', live()), (error: unknown) => error instanceof DohError && error.reason === 'unavailable');
    assert.equal(fake.calls.length, 2);
  });

  it('JSON com formato inesperado conta como falha do provedor, nunca é usado', async () => {
    const fetchFn: DohFetch = async () => new Response(JSON.stringify({ Status: 0, Answer: [{ type: 'A', data: 5 }] }), { status: 200 });
    const query = createDohClient({ fetchFn, checkTimeoutMs: 100 });
    await assert.rejects(query('exemplo.com.br', 'A', live()), (error: unknown) => error instanceof DohError);
  });

  it('resposta enorme é descartada', async () => {
    const fetchFn: DohFetch = async () => new Response(JSON.stringify({ Status: 0, pad: 'x'.repeat(70_000) }), { status: 200 });
    const query = createDohClient({ fetchFn, checkTimeoutMs: 100 });
    await assert.rejects(query('exemplo.com.br', 'A', live()), (error: unknown) => error instanceof DohError);
  });
});

describe('DoH: tempo e cancelamento', () => {
  it('provedor pendurado: o primário recebe só a sua fatia e a reserva fica com o resto, dentro do orçamento da verificação', async () => {
    const { query } = client(() => 'hang', { checkTimeoutMs: 300, primaryShare: 0.5 });
    const started = Date.now();
    await assert.rejects(query('exemplo.com.br', 'A', live()), (error: unknown) => error instanceof DohError && error.reason === 'unavailable');
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 250, `usou o orçamento (${elapsed} ms)`);
    assert.ok(elapsed < 1500, `e não passou dele (${elapsed} ms)`);
  });

  it('fetch que ignora o sinal não trava: a corrida com o tempo limite resolve', async () => {
    const fetchFn: DohFetch = () => new Promise<Response>(() => {});
    const query = createDohClient({ fetchFn, checkTimeoutMs: 120 });
    const started = Date.now();
    await assert.rejects(query('exemplo.com.br', 'A', live()), (error: unknown) => error instanceof DohError);
    assert.ok(Date.now() - started < 1500);
  });

  it('sinal já abortado: nenhuma consulta é feita', async () => {
    const { fake, query } = client(() => 'ok');
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(query('exemplo.com.br', 'A', controller.signal), (error: unknown) => error instanceof DohError && error.reason === 'aborted');
    assert.equal(fake.calls.length, 0);
  });

  it('abortar durante a consulta cancela e não tenta a reserva', async () => {
    const { fake, query } = client(() => 'hang', { checkTimeoutMs: 5000 });
    const controller = new AbortController();
    const pending = query('exemplo.com.br', 'A', controller.signal);
    setTimeout(() => controller.abort(), 30);
    await assert.rejects(pending, (error: unknown) => error instanceof DohError && error.reason === 'aborted');
    assert.equal(fake.calls.length, 1, 'só o primário foi consultado');
  });
});

describe('txtValue', () => {
  it('junta os pedaços do TXT e trata escapes', () => {
    assert.equal(txtValue('"v=spf1 " "-all"'), 'v=spf1 -all');
    assert.equal(txtValue('"abc"'), 'abc');
    assert.equal(txtValue('"a\\"b"'), 'a"b');
    assert.equal(txtValue('sem aspas'), 'sem aspas');
  });
});
