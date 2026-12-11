import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { normalizeTarget } from '../../server-lib/tools/target.js';
import { ToolError } from '../../server-lib/tools/types.js';

describe('normalizeTarget: aceita', () => {
  const cases: Array<[string, string, string]> = [
    ['suaempresa.com.br', 'suaempresa.com.br', 'suaempresa.com.br'],
    ['https://WWW.SuaEmpresa.com.br:8443/caminho?q=1#x', 'www.suaempresa.com.br', 'suaempresa.com.br'],
    ['  example.com  ', 'example.com', 'example.com'],
    ['http://example.com', 'example.com', 'example.com'],
    ['example.com.', 'example.com', 'example.com'],
    ['bücher.de', 'xn--bcher-kva.de', 'xn--bcher-kva.de'],
    ['a.b.example.co.uk', 'a.b.example.co.uk', 'example.co.uk'],
  ];
  for (const [input, hostname, registrableDomain] of cases) {
    it(JSON.stringify(input), () => {
      assert.deepEqual(normalizeTarget(input), { hostname, registrableDomain });
    });
  }
});

describe('normalizeTarget: recusa com invalid_target', () => {
  const cases: Array<[string, unknown]> = [
    ['vazio', ''],
    ['só espaços', '   '],
    ['não é string', 123],
    ['nulo', null],
    ['localhost', 'localhost'],
    ['localhost com porta', 'http://localhost:3000'],
    ['subdomínio de localhost', 'app.localhost'],
    ['IPv4 loopback', '127.0.0.1'],
    ['IPv4 privado', '10.0.0.1'],
    ['IPv4 público (IP não é domínio)', '8.8.8.8'],
    ['IPv4 em URL', 'https://192.168.0.1/admin'],
    ['IPv4 decimal', '2130706433'],
    ['IPv4 hexadecimal', '0x7f000001'],
    ['IPv4 curto', '127.1'],
    ['IPv6 loopback', '[::1]'],
    ['IPv6 em URL', 'http://[2606:4700:4700::1111]/'],
    ['.local', 'impressora.local'],
    ['.internal', 'api.internal'],
    ['.localdomain', 'host.localdomain'],
    ['.lan', 'roteador.lan'],
    ['reservado .test', 'example.test'],
    ['reservado .invalid', 'example.invalid'],
    ['reverso .arpa', '1.0.0.127.in-addr.arpa'],
    ['sem ponto', 'intranet'],
    ['sufixo público puro', 'com.br'],
    ['TLD inexistente', 'example.naoexiste'],
    ['credenciais na URL', 'https://user:senha@example.com'],
    ['mailto', 'mailto:alguem@example.com'],
    ['esquema ftp', 'ftp://example.com'],
    ['esquema javascript', 'javascript:alert(1)'],
    ['espaço no meio', 'exa mple.com'],
    ['quebra de linha', 'example.com\nhost: evil.com'],
    ['label vazia', 'example..com'],
    ['label com underscore', 'foo_bar.example.com'],
    ['label começando com hífen', '-foo.example.com'],
    ['label > 63', `${'a'.repeat(64)}.example.com`],
    ['hostname > 253', `${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.${'e'.repeat(20)}.com`],
    ['entrada gigante', `${'a'.repeat(3000)}.com`],
  ];
  for (const [name, input] of cases) {
    it(name, () => {
      assert.throws(
        () => normalizeTarget(input),
        (error: unknown) => error instanceof ToolError && error.code === 'invalid_target',
      );
    });
  }
});
