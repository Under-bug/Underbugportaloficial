import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createSafeFetch,
  USER_AGENT,
  type Resolver,
  type Transport,
  type TransportRequest,
  type TransportResponse,
} from '../../server-lib/tools/safe-fetch.js';
import { ToolError, type ToolErrorCode } from '../../server-lib/tools/types.js';

const PUBLIC_IP = '93.184.216.34';
const OTHER_PUBLIC_IP = '8.8.8.8';

function makeResolver(table: Record<string, string[] | Error | Array<string[]>>) {
  const calls: string[] = [];
  const counters = new Map<string, number>();
  const resolve: Resolver = async (hostname) => {
    calls.push(hostname);
    const entry = table[hostname];
    if (!entry) throw Object.assign(new Error('not found'), { code: 'ENOTFOUND' });
    if (entry instanceof Error) throw entry;
    // Lista de listas = respostas sucessivas (simula DNS que muda entre consultas).
    if (Array.isArray(entry[0])) {
      const index = counters.get(hostname) ?? 0;
      counters.set(hostname, index + 1);
      const lists = entry as string[][];
      return lists[Math.min(index, lists.length - 1)];
    }
    return entry as string[];
  };
  return { resolve, calls };
}

function makeTransport(handler: (request: TransportRequest) => Partial<TransportResponse> | Error) {
  const requests: TransportRequest[] = [];
  const transport: Transport = async (request) => {
    requests.push(request);
    const outcome = handler(request);
    if (outcome instanceof Error) throw outcome;
    return { status: 200, headers: {}, body: new Uint8Array(), truncated: false, ...outcome };
  };
  return { transport, requests };
}

async function assertToolError(promise: Promise<unknown>, code: ToolErrorCode) {
  await assert.rejects(promise, (error: unknown) => error instanceof ToolError && error.code === code);
}

describe('safeFetch: caminho feliz', () => {
  it('conecta ao IP já validado, com o nome só no URL/Host, e usa o User-Agent fixo', async () => {
    const { resolve, calls } = makeResolver({ 'exemplo.com.br': [PUBLIC_IP] });
    const { transport, requests } = makeTransport(() => ({ status: 200, body: new Uint8Array([1, 2, 3]) }));
    const result = await createSafeFetch({ resolve, transport })('https://exemplo.com.br/caminho?x=1');

    assert.equal(result.status, 200);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].ip, PUBLIC_IP);
    assert.equal(requests[0].family, 4);
    assert.equal(requests[0].url.hostname, 'exemplo.com.br');
    assert.equal(requests[0].headers['User-Agent'], USER_AGENT);
    assert.equal(calls.length, 1, 'uma única resolução por salto: sem segunda consulta que permita rebinding');
  });

  it('limita o corpo a 64 KB mesmo que o chamador peça mais', async () => {
    const { resolve } = makeResolver({ 'exemplo.com.br': [PUBLIC_IP] });
    const { transport, requests } = makeTransport(() => ({}));
    await createSafeFetch({ resolve, transport })('https://exemplo.com.br/', { maxBytes: 10_000_000 });
    assert.equal(requests[0].maxBytes, 64 * 1024);
  });

  it('aceita as portas 80 e 443 explícitas', async () => {
    const { resolve } = makeResolver({ 'exemplo.com.br': [PUBLIC_IP] });
    const { transport } = makeTransport(() => ({}));
    const safeFetch = createSafeFetch({ resolve, transport });
    await safeFetch('http://exemplo.com.br:80/');
    await safeFetch('https://exemplo.com.br:443/');
  });
});

describe('safeFetch: DNS e IP', () => {
  it('domínio inexistente: domain_not_found, sem tocar na rede', async () => {
    const { resolve } = makeResolver({});
    const { transport, requests } = makeTransport(() => ({}));
    await assertToolError(createSafeFetch({ resolve, transport })('https://nao-existe.com.br/'), 'domain_not_found');
    assert.equal(requests.length, 0);
  });

  it('resposta DNS vazia: domain_not_found', async () => {
    const { resolve } = makeResolver({ 'vazio.com.br': [] });
    const { transport } = makeTransport(() => ({}));
    await assertToolError(createSafeFetch({ resolve, transport })('https://vazio.com.br/'), 'domain_not_found');
  });

  it('falha de DNS que não é "não existe": dns_unavailable', async () => {
    const { resolve } = makeResolver({ 'x.com.br': Object.assign(new Error('servfail'), { code: 'ESERVFAIL' }) });
    const { transport } = makeTransport(() => ({}));
    await assertToolError(createSafeFetch({ resolve, transport })('https://x.com.br/'), 'dns_unavailable');
  });

  it('alvo que resolve para 10.0.0.1: private_target, sem tocar na rede', async () => {
    const { resolve } = makeResolver({ 'interno.com.br': ['10.0.0.1'] });
    const { transport, requests } = makeTransport(() => ({}));
    await assertToolError(createSafeFetch({ resolve, transport })('https://interno.com.br/'), 'private_target');
    assert.equal(requests.length, 0);
  });

  it('qualquer IP não público entre vários reprova o domínio inteiro', async () => {
    const { resolve } = makeResolver({ 'misto.com.br': [PUBLIC_IP, '10.0.0.1'] });
    const { transport, requests } = makeTransport(() => ({}));
    await assertToolError(createSafeFetch({ resolve, transport })('https://misto.com.br/'), 'private_target');
    assert.equal(requests.length, 0);
  });

  for (const ip of ['127.0.0.1', '169.254.169.254', '100.64.0.1', '192.168.0.10', '::1', 'fd00:ec2::254', '::ffff:10.0.0.1']) {
    it(`bloqueia domínio que resolve para ${ip}`, async () => {
      const { resolve } = makeResolver({ 'alvo.com.br': [ip] });
      const { transport, requests } = makeTransport(() => ({}));
      await assertToolError(createSafeFetch({ resolve, transport })('https://alvo.com.br/'), 'private_target');
      assert.equal(requests.length, 0);
    });
  }

  it('IPv6 público é aceito e a família é 6', async () => {
    const { resolve } = makeResolver({ 'v6.com.br': ['2606:4700:4700::1111'] });
    const { transport, requests } = makeTransport(() => ({}));
    await createSafeFetch({ resolve, transport })('https://v6.com.br/');
    assert.equal(requests[0].family, 6);
  });

  it('tenta o próximo IP público se a conexão ao primeiro falhar', async () => {
    const { resolve } = makeResolver({ 'dois.com.br': [PUBLIC_IP, OTHER_PUBLIC_IP] });
    const { transport, requests } = makeTransport((request) =>
      request.ip === PUBLIC_IP ? Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }) : { status: 204 },
    );
    const result = await createSafeFetch({ resolve, transport })('https://dois.com.br/');
    assert.equal(result.status, 204);
    assert.deepEqual(
      requests.map((request) => request.ip),
      [PUBLIC_IP, OTHER_PUBLIC_IP],
    );
  });
});

describe('safeFetch: destino da URL', () => {
  const blocked: Array<[string, string]> = [
    ['http://localhost/', 'localhost'],
    ['http://127.0.0.1/', 'IP literal'],
    ['http://[::1]/', 'IPv6 literal'],
    ['http://169.254.169.254/latest/meta-data/', 'metadata por IP'],
    ['https://exemplo.com.br:8443/', 'porta 8443'],
    ['http://exemplo.com.br:22/', 'porta 22'],
    ['ftp://exemplo.com.br/', 'protocolo ftp'],
    ['file:///etc/passwd', 'protocolo file'],
    ['https://user:senha@exemplo.com.br/', 'credenciais'],
    ['isto não é url', 'URL inválida'],
  ];
  for (const [url, why] of blocked) {
    it(`bloqueia ${why}`, async () => {
      const { resolve, calls } = makeResolver({ 'exemplo.com.br': [PUBLIC_IP] });
      const { transport, requests } = makeTransport(() => ({}));
      await assertToolError(createSafeFetch({ resolve, transport })(url), 'blocked_destination');
      assert.equal(requests.length, 0);
      assert.equal(calls.length, 0, 'nem DNS é consultado para destino proibido');
    });
  }
});

describe('safeFetch: followRedirects (opção explícita; o padrão continua seguindo)', () => {
  const redirecting = (location: string) =>
    makeTransport((request) =>
      request.url.hostname === 'a.com.br' ? { status: 301, headers: { location } } : { status: 200 },
    );

  it('padrão e followRedirects:true continuam seguindo o redirect (comportamento preservado)', async () => {
    for (const options of [undefined, {}, { followRedirects: true }]) {
      const { resolve } = makeResolver({ 'a.com.br': [PUBLIC_IP], 'b.com.br': [OTHER_PUBLIC_IP] });
      const { transport, requests } = redirecting('https://b.com.br/final');
      const result = await createSafeFetch({ resolve, transport })('https://a.com.br/', options);
      assert.equal(result.status, 200);
      assert.equal(result.url, 'https://b.com.br/final');
      assert.equal(requests.length, 2);
    }
  });

  it('followRedirects:false devolve o 3xx com Location e NÃO conecta nem resolve o destino', async () => {
    const { resolve, calls } = makeResolver({ 'a.com.br': [PUBLIC_IP], 'b.com.br': [OTHER_PUBLIC_IP] });
    const { transport, requests } = redirecting('https://b.com.br/final');
    const result = await createSafeFetch({ resolve, transport })('https://a.com.br/', { followRedirects: false });
    assert.equal(result.status, 301);
    assert.equal(result.headers.location, 'https://b.com.br/final');
    assert.equal(result.url, 'https://a.com.br/');
    assert.deepEqual(result.redirects, []);
    assert.equal(requests.length, 1, 'uma única conexão');
    assert.deepEqual(calls, ['a.com.br'], 'o destino do redirect nem é resolvido');
  });

  it('followRedirects:false vale para todos os 3xx (301, 302, 303, 307, 308)', async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      const { resolve } = makeResolver({ 'a.com.br': [PUBLIC_IP] });
      const { transport, requests } = makeTransport(() => ({ status, headers: { location: 'https://interno.test/' } }));
      const result = await createSafeFetch({ resolve, transport })('http://a.com.br/', { followRedirects: false });
      assert.equal(result.status, status);
      assert.equal(requests.length, 1);
    }
  });

  it('followRedirects:false não relaxa o anti-SSRF do PRIMEIRO destino (IP privado, porta, esquema)', async () => {
    const { resolve } = makeResolver({ 'a.com.br': ['10.0.0.9'] });
    const { transport, requests } = makeTransport(() => ({}));
    const safeFetch = createSafeFetch({ resolve, transport });
    await assertToolError(safeFetch('http://a.com.br/', { followRedirects: false }), 'private_target');
    await assertToolError(safeFetch('http://a.com.br:8080/', { followRedirects: false }), 'blocked_destination');
    await assertToolError(safeFetch('ftp://a.com.br/', { followRedirects: false }), 'blocked_destination');
    await assertToolError(safeFetch('http://127.0.0.1/', { followRedirects: false }), 'blocked_destination');
    assert.equal(requests.length, 0);
  });

  it('followRedirects:false mantém o respeito ao sinal de abort', async () => {
    const { resolve } = makeResolver({ 'a.com.br': [PUBLIC_IP] });
    const { transport, requests } = makeTransport(() => ({}));
    const controller = new AbortController();
    controller.abort();
    await assertToolError(
      createSafeFetch({ resolve, transport })('http://a.com.br/', { followRedirects: false, signal: controller.signal }),
      'target_timeout',
    );
    assert.equal(requests.length, 0);
  });

  it('resposta que não é redirect volta igual com followRedirects:false', async () => {
    const { resolve } = makeResolver({ 'a.com.br': [PUBLIC_IP] });
    const { transport } = makeTransport(() => ({ status: 200, headers: { 'x-a': '1' } }));
    const result = await createSafeFetch({ resolve, transport })('http://a.com.br/', { followRedirects: false });
    assert.equal(result.status, 200);
    assert.equal(result.headers['x-a'], '1');
  });
});

describe('safeFetch: redirects', () => {
  it('segue redirect para outro domínio público, revalidando e conectando ao IP do novo destino', async () => {
    const { resolve, calls } = makeResolver({ 'a.com.br': [PUBLIC_IP], 'b.com.br': [OTHER_PUBLIC_IP] });
    const { transport, requests } = makeTransport((request) =>
      request.url.hostname === 'a.com.br'
        ? { status: 301, headers: { location: 'https://b.com.br/final' } }
        : { status: 200 },
    );
    const result = await createSafeFetch({ resolve, transport })('https://a.com.br/');
    assert.equal(result.status, 200);
    assert.equal(result.url, 'https://b.com.br/final');
    assert.deepEqual(result.redirects, ['https://b.com.br/final']);
    assert.deepEqual(calls, ['a.com.br', 'b.com.br']);
    assert.deepEqual(
      requests.map((request) => [request.url.hostname, request.ip]),
      [
        ['a.com.br', PUBLIC_IP],
        ['b.com.br', OTHER_PUBLIC_IP],
      ],
    );
  });

  it('resolve Location relativo no mesmo host', async () => {
    const { resolve } = makeResolver({ 'a.com.br': [PUBLIC_IP] });
    let first = true;
    const { transport, requests } = makeTransport(() => {
      if (first) {
        first = false;
        return { status: 302, headers: { location: '/login' } };
      }
      return { status: 200 };
    });
    const result = await createSafeFetch({ resolve, transport })('https://a.com.br/');
    assert.equal(result.url, 'https://a.com.br/login');
    assert.equal(requests.length, 2);
  });

  it('redirect para domínio que resolve a IP privado é bloqueado antes de conectar', async () => {
    const { resolve } = makeResolver({ 'a.com.br': [PUBLIC_IP], 'interno.com.br': ['10.0.0.1'] });
    const { transport, requests } = makeTransport(() => ({
      status: 302,
      headers: { location: 'https://interno.com.br/' },
    }));
    await assertToolError(createSafeFetch({ resolve, transport })('https://a.com.br/'), 'blocked_destination');
    assert.equal(requests.length, 1, 'só o primeiro salto foi feito');
  });

  const redirectTargets: Array<[string, string]> = [
    ['http://127.0.0.1/admin', 'IP literal'],
    ['http://169.254.169.254/latest/meta-data/', 'metadata'],
    ['http://localhost:3000/', 'localhost'],
    ['https://b.com.br:8443/', 'porta fora de 80/443'],
    ['ftp://b.com.br/', 'protocolo ftp'],
    ['https://user:x@b.com.br/', 'credenciais'],
  ];
  for (const [location, why] of redirectTargets) {
    it(`redirect para ${why} é bloqueado`, async () => {
      const { resolve } = makeResolver({ 'a.com.br': [PUBLIC_IP], 'b.com.br': [OTHER_PUBLIC_IP] });
      const { transport, requests } = makeTransport(() => ({ status: 302, headers: { location } }));
      await assertToolError(createSafeFetch({ resolve, transport })('https://a.com.br/'), 'blocked_destination');
      assert.equal(requests.length, 1);
    });
  }

  it('redirect para domínio inexistente: blocked_destination (não "domínio não existe")', async () => {
    const { resolve } = makeResolver({ 'a.com.br': [PUBLIC_IP] });
    const { transport } = makeTransport(() => ({ status: 302, headers: { location: 'https://sumiu.com.br/' } }));
    await assertToolError(createSafeFetch({ resolve, transport })('https://a.com.br/'), 'blocked_destination');
  });

  it('aceita exatamente 5 redirects e recusa o sexto', async () => {
    const hosts: Record<string, string[]> = {};
    for (let i = 0; i <= 6; i += 1) hosts[`h${i}.com.br`] = [PUBLIC_IP];
    const { resolve } = makeResolver(hosts);

    // 5 redirects seguidos de 200: passa.
    const ok = makeTransport((request) => {
      const index = Number(/^h(\d)\./.exec(request.url.hostname)?.[1]);
      return index < 5 ? { status: 302, headers: { location: `https://h${index + 1}.com.br/` } } : { status: 200 };
    });
    const result = await createSafeFetch({ resolve, transport: ok.transport })('https://h0.com.br/');
    assert.equal(result.redirects.length, 5);
    assert.equal(ok.requests.length, 6);

    // Sempre redirecionando: o sexto redirect é recusado.
    const loop = makeTransport((request) => {
      const index = Number(/^h(\d)\./.exec(request.url.hostname)?.[1]);
      return { status: 302, headers: { location: `https://h${(index + 1) % 7}.com.br/` } };
    });
    await assertToolError(createSafeFetch({ resolve, transport: loop.transport })('https://h0.com.br/'), 'blocked_destination');
    assert.equal(loop.requests.length, 6);
  });

  it('DNS rebinding: o segundo salto é resolvido de novo e revalidado (público → privado)', async () => {
    const { resolve, calls } = makeResolver({
      'a.com.br': [PUBLIC_IP],
      // primeira resposta pública, segunda privada: o IP validado de um salto nunca vale para o outro
      'b.com.br': [[OTHER_PUBLIC_IP], ['10.0.0.1']],
    });
    let hop = 0;
    const { transport, requests } = makeTransport(() => {
      hop += 1;
      if (hop === 1) return { status: 302, headers: { location: 'https://b.com.br/' } };
      if (hop === 2) return { status: 302, headers: { location: 'https://b.com.br/outra' } };
      return { status: 200 };
    });
    await assertToolError(createSafeFetch({ resolve, transport })('https://a.com.br/'), 'blocked_destination');
    assert.deepEqual(calls, ['a.com.br', 'b.com.br', 'b.com.br']);
    assert.equal(requests.length, 2, 'nenhuma conexão ao IP privado');
    assert.ok(requests.every((request) => request.ip !== '10.0.0.1'));
  });
});

describe('resolvedor DNS real (só localhost, sem rede externa)', () => {
  it('localhost resolve para loopback e é recusado como private_target', async () => {
    const { nodeResolver, resolvePublicAddresses } = await import('../../server-lib/tools/safe-fetch.js');
    await assertToolError(resolvePublicAddresses(nodeResolver, 'localhost'), 'private_target');
  });
});

describe('safeFetch: falhas de conexão', () => {
  it('timeout vira target_timeout', async () => {
    const { resolve } = makeResolver({ 'lento.com.br': [PUBLIC_IP] });
    const { transport } = makeTransport(() => Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }));
    await assertToolError(createSafeFetch({ resolve, transport })('https://lento.com.br/'), 'target_timeout');
  });

  it('conexão recusada vira target_unreachable', async () => {
    const { resolve } = makeResolver({ 'fora.com.br': [PUBLIC_IP] });
    const { transport } = makeTransport(() => Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
    await assertToolError(createSafeFetch({ resolve, transport })('https://fora.com.br/'), 'target_unreachable');
  });
});
