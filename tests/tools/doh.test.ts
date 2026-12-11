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

/** Corpo em stream que conta quantos pedaços foram puxados e se o leitor foi cancelado. */
function countingStream(options: { chunkBytes?: number; chunks?: number; stallAfter?: number }) {
  const state = { pulled: 0, cancelled: false };
  const chunk = new Uint8Array(options.chunkBytes ?? 16 * 1024).fill(120); // 'x'
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (options.stallAfter !== undefined && state.pulled >= options.stallAfter) {
          await new Promise(() => {}); // trava depois de N pedaços
        }
        if (options.chunks !== undefined && state.pulled >= options.chunks) {
          controller.close();
          return;
        }
        state.pulled += 1;
        controller.enqueue(chunk);
      },
      cancel() {
        state.cancelled = true;
      },
    },
    { highWaterMark: 0 }, // só puxa quando alguém lê: o contador reflete a leitura real
  );
  return { state, response: () => new Response(body, { status: 200 }) };
}

const okJson = (extra = '') => JSON.stringify({ Status: 0, Answer: [{ type: 1, data: '93.184.216.34' }], pad: extra });

// timeout na suíte como segurança extra contra travamento do CI.
describe('DoH: corpo limitado enquanto o stream é lido (64 KB, em bytes)', { timeout: 8000 }, () => {
  it('stream de 8 MB no Cloudflare: lê no máximo ~64 KB, cancela o leitor e usa o Google', async () => {
    const huge = countingStream({ chunks: 512 }); // 512 pedaços de 16 KB = 8 MB (finito: uma regressão falha, não trava)
    const fetchFn: DohFetch = async (url) =>
      url.startsWith('https://1.1.1.1') ? huge.response() : new Response(okJson(), { status: 200 });
    const query = createDohClient({ fetchFn, checkTimeoutMs: 1000 });
    const response = await query('exemplo.com.br', 'A', live());
    assert.equal(response.provider, 'google');
    assert.equal(huge.state.cancelled, true, 'leitor cancelado');
    assert.ok(huge.state.pulled <= 5, `leu só ${huge.state.pulled} pedaços de 16 KB (limite 64 KB = 4 pedaços + o que estoura)`);
  });

  it('stream de 8 MB nos dois provedores: unavailable, os dois leitores cancelados, leitura limitada', async () => {
    const one = countingStream({ chunks: 512 });
    const two = countingStream({ chunks: 512 });
    const fetchFn: DohFetch = async (url) => (url.startsWith('https://1.1.1.1') ? one.response() : two.response());
    const query = createDohClient({ fetchFn, checkTimeoutMs: 1000 });
    await assert.rejects(query('exemplo.com.br', 'A', live()), (error: unknown) => error instanceof DohError && error.reason === 'unavailable');
    for (const stream of [one, two]) {
      assert.equal(stream.state.cancelled, true);
      assert.ok(stream.state.pulled <= 5, `pulled ${stream.state.pulled}`);
    }
  });

  it('o limite é em bytes, não em caracteres (UTF-8 de 2 bytes)', async () => {
    // 40 000 caracteres "é" = 80 000 bytes: passaria numa checagem por caracteres, mas excede 64 KB em bytes.
    const body = okJson('é'.repeat(40_000));
    assert.ok(body.length < 64 * 1024 && Buffer.byteLength(body) > 64 * 1024);
    const fetchFn: DohFetch = async () => new Response(body, { status: 200 });
    const query = createDohClient({ fetchFn, checkTimeoutMs: 300 });
    await assert.rejects(query('exemplo.com.br', 'A', live()), (error: unknown) => error instanceof DohError);
  });

  it('exatamente 64 KB passa; 1 byte a mais falha', async () => {
    const withBytes = (size: number) => {
      const empty = Buffer.byteLength(okJson(''));
      return okJson('x'.repeat(size - empty));
    };
    const exact = withBytes(64 * 1024);
    assert.equal(Buffer.byteLength(exact), 64 * 1024);
    const over = withBytes(64 * 1024 + 1);
    const ok = createDohClient({ fetchFn: async () => new Response(exact, { status: 200 }), checkTimeoutMs: 300 });
    assert.equal((await ok('exemplo.com.br', 'A', live())).rcode, 0);
    const tooBig = createDohClient({ fetchFn: async () => new Response(over, { status: 200 }), checkTimeoutMs: 300 });
    await assert.rejects(tooBig('exemplo.com.br', 'A', live()), (error: unknown) => error instanceof DohError);
  });

  it('Content-Length maior que 64 KB: recusa sem ler nenhum byte do corpo e cancela', async () => {
    const stream = countingStream({ chunks: 512 });
    const fetchFn: DohFetch = async (url) =>
      url.startsWith('https://1.1.1.1')
        ? new Response(stream.response().body, { status: 200, headers: { 'content-length': String(10 * 1024 * 1024) } })
        : new Response(okJson(), { status: 200 });
    const query = createDohClient({ fetchFn, checkTimeoutMs: 1000 });
    const response = await query('exemplo.com.br', 'A', live());
    assert.equal(response.provider, 'google');
    assert.equal(stream.state.pulled, 0, 'nenhum pedaço foi lido');
    assert.equal(stream.state.cancelled, true);
  });

  it('corpo normal e pequeno continua funcionando em vários pedaços', async () => {
    const text = okJson();
    const bytes = new TextEncoder().encode(text);
    const half = Math.floor(bytes.length / 2);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, half));
        controller.enqueue(bytes.slice(half));
        controller.close();
      },
    });
    const query = createDohClient({ fetchFn: async () => new Response(body, { status: 200 }), checkTimeoutMs: 300 });
    const response = await query('exemplo.com.br', 'A', live());
    assert.deepEqual(response.answers.map((answer) => answer.data), ['93.184.216.34']);
  });

  it('abortar no meio da leitura: para, cancela o leitor e não tenta a reserva', async () => {
    const stalled = countingStream({ chunkBytes: 1024, stallAfter: 2 });
    const urls: string[] = [];
    const fetchFn: DohFetch = async (url) => {
      urls.push(url);
      return stalled.response();
    };
    const query = createDohClient({ fetchFn, checkTimeoutMs: 5000 });
    const controller = new AbortController();
    const pending = query('exemplo.com.br', 'A', controller.signal);
    pending.catch(() => {});
    setTimeout(() => controller.abort(), 40);
    await assert.rejects(pending, (error: unknown) => error instanceof DohError && error.reason === 'aborted');
    assert.equal(stalled.state.pulled, 2, 'leu o que já tinha chegado e parou');
    assert.equal(stalled.state.cancelled, true, 'a leitura pendente foi cancelada pelo sinal');
    assert.equal(urls.length, 1, 'não tentou a reserva');
  });

  it('leitura pendente + abort externo: o leitor é cancelado na hora, sem esperar o fetch nem o tempo da fatia', async () => {
    const stalled = countingStream({ chunkBytes: 512, stallAfter: 1 });
    const urls: string[] = [];
    const fetchFn: DohFetch = async (url) => {
      urls.push(url);
      return stalled.response(); // ignora o sinal: nada além do nosso código pode cancelar o stream
    };
    const query = createDohClient({ fetchFn, checkTimeoutMs: 60_000 });
    const controller = new AbortController();
    const pending = query('exemplo.com.br', 'A', controller.signal);
    pending.catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 30)); // o read() já está pendente
    assert.equal(stalled.state.pulled, 1);
    assert.equal(stalled.state.cancelled, false, 'ainda lendo');
    controller.abort();
    await assert.rejects(pending, (error: unknown) => error instanceof DohError && error.reason === 'aborted');
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(stalled.state.cancelled, true, 'cancelado pelo abort, não por timeout');
    assert.equal(urls.length, 1, 'abort externo não aciona a reserva');
  });

  it('timeout da fatia com leitura pendente também cancela o leitor e cai na reserva', async () => {
    const stalled = countingStream({ chunkBytes: 512, stallAfter: 1 });
    const fetchFn: DohFetch = async (url) =>
      url.startsWith('https://1.1.1.1') ? stalled.response() : new Response(okJson(), { status: 200 });
    const query = createDohClient({ fetchFn, checkTimeoutMs: 200, primaryShare: 0.5 });
    const response = await query('exemplo.com.br', 'A', live());
    assert.equal(response.provider, 'google');
    assert.equal(stalled.state.cancelled, true);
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
