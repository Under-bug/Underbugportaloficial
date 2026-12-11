import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { nodeTransport } from '../../server-lib/tools/transport.js';

/** Servidor local em 127.0.0.1: nenhuma chamada externa. Só valida o comportamento do transporte real. */
let server: http.Server;
let port: number;
let lastRequest: { host?: string; userAgent?: string; url?: string; method?: string } = {};

before(async () => {
  server = http.createServer((req, res) => {
    lastRequest = { host: req.headers.host, userAgent: req.headers['user-agent'], url: req.url, method: req.method };
    if (req.url?.startsWith('/grande')) {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write('a'.repeat(300_000));
      res.end();
    } else if (req.url?.startsWith('/redirect')) {
      res.writeHead(302, { Location: 'http://127.0.0.1:1/nao-seguir' });
      res.end();
    } else if (req.url?.startsWith('/trava')) {
      // nunca responde
    } else {
      res.writeHead(200, { 'X-Teste': 'sim' });
      res.end('olá');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

after(() => {
  server.closeAllConnections();
  server.close();
});

const request = (path: string, overrides: Record<string, unknown> = {}) => ({
  url: new URL(`http://dominio-que-nao-existe.example.test:${port}${path}`),
  ip: '127.0.0.1',
  family: 4 as const,
  method: 'GET' as const,
  headers: { 'User-Agent': 'UnderBugSecurityCheck/1.0 (teste)' },
  timeoutMs: 3000,
  maxBytes: 64 * 1024,
  ...overrides,
});

describe('nodeTransport (servidor local, sem rede externa)', () => {
  it('conecta ao IP informado mesmo que o nome não exista no DNS, e envia o nome no Host', async () => {
    const response = await nodeTransport(request('/ola?x=1'));
    assert.equal(response.status, 200);
    assert.equal(Buffer.from(response.body).toString(), 'olá');
    assert.equal(response.headers['x-teste'], 'sim');
    assert.equal(response.truncated, false);
    assert.equal(lastRequest.host, `dominio-que-nao-existe.example.test:${port}`);
    assert.equal(lastRequest.url, '/ola?x=1');
    assert.equal(lastRequest.userAgent, 'UnderBugSecurityCheck/1.0 (teste)');
  });

  it('corta o corpo em maxBytes e marca truncated', async () => {
    const response = await nodeTransport(request('/grande', { maxBytes: 1000 }));
    assert.equal(response.body.length, 1000);
    assert.equal(response.truncated, true);
  });

  it('não segue redirects: devolve o 302 com Location', async () => {
    const response = await nodeTransport(request('/redirect'));
    assert.equal(response.status, 302);
    assert.equal(response.headers.location, 'http://127.0.0.1:1/nao-seguir');
  });

  it('respeita o tempo limite com ETIMEDOUT', async () => {
    await assert.rejects(nodeTransport(request('/trava', { timeoutMs: 150 })), (error: unknown) => {
      return (error as { code?: string }).code === 'ETIMEDOUT';
    });
  });

  it('conexão recusada rejeita (sem cair em outro IP)', async () => {
    await assert.rejects(nodeTransport(request('/', { url: new URL('http://dominio-que-nao-existe.example.test:1/') })));
  });
});
