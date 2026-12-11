import assert from 'node:assert/strict';
import net from 'node:net';
import tls from 'node:tls';
import { afterEach, describe, it } from 'node:test';
import {
  classifyLegacyProbe,
  createCertRunner,
  F_SCORE_CAP,
  WEIGHTS,
  type LegacyOutcome,
} from '../../server-lib/tools/cert.js';
import type { ToolContext } from '../../server-lib/tools/pipeline.js';
import type { PublicAddress } from '../../server-lib/tools/safe-fetch.js';
import { createTlsProbe, TlsProbeError, type TlsProbe, type TlsProbeRequest, type TlsProbeResult } from '../../server-lib/tools/tls.js';
import { ToolError, type CheckStatus, type ToolCheck } from '../../server-lib/tools/types.js';
import { errorOf, makeDeps, post, resultOf } from './helpers.js';
import { DAY, issueCertificate, keyOf, type IssuedCertificate, type KeyKind } from './x509-fixture.js';

const D = 'exemplo.com.br';
/** Relógio fixo dos testes com sonda falsa: os limiares de validade ficam exatos e repetíveis. */
const NOW = Date.UTC(2026, 5, 1, 12, 0, 0);
const PUBLIC: PublicAddress = { ip: '93.184.216.34', family: 4 };

interface LeafOptions {
  /** Quando vence, em ms depois de NOW (negativo = já venceu). */
  endsIn?: number;
  /** Quando passa a valer, em ms depois de NOW (padrão: 60 dias atrás). */
  startsIn?: number;
  key?: KeyKind;
  san?: string[];
  cn?: string;
  hash?: 'sha256' | 'sha384' | 'sha512' | 'sha1';
  issuer?: { commonName: string; key: ReturnType<typeof keyOf> };
  base?: number;
}

function leaf(options: LeafOptions = {}): IssuedCertificate {
  const base = options.base ?? NOW;
  return issueCertificate({
    commonName: options.cn ?? D,
    san: options.san ?? [D, `www.${D}`],
    key: keyOf(options.key ?? 'rsa2048'),
    issuer: options.issuer,
    notBefore: new Date(base + (options.startsIn ?? -60 * DAY)),
    notAfter: new Date(base + (options.endsIn ?? 90 * DAY)),
    hash: options.hash,
  });
}

// ---------------------------------------------------------------- sonda falsa

type Outcome = TlsProbeResult | TlsProbeError | 'hang';
type LegacySpec = LegacyOutcome | TlsProbeError;

/** Erro idêntico ao que o OpenSSL entrega quando o SERVIDOR responde com o alerta de versão do protocolo. */
const peerVersionAlert = () =>
  new TlsProbeError(
    'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION',
    '00000000:error:0A00042E:SSL routines:ssl3_read_bytes:tlsv1 alert protocol version:ssl\\record\\rec_layer_s3.c:918:SSL alert number 70',
  );

const handshake = (cert: IssuedCertificate | null, overrides: Partial<TlsProbeResult> = {}): TlsProbeResult => ({
  protocol: 'TLSv1.3',
  cipher: 'TLS_AES_256_GCM_SHA384',
  authorized: true,
  authorizationError: null,
  certificate: cert ? new Uint8Array(cert.der) : null,
  ocspStapled: false,
  ...overrides,
});

interface FakeSpec {
  strict?: Outcome;
  strictByIp?: Record<string, Outcome>;
  diagnostic?: Outcome;
  legacy?: Partial<Record<'TLSv1' | 'TLSv1.1', LegacySpec>>;
}

function fakeProbe(spec: FakeSpec) {
  const calls: TlsProbeRequest[] = [];
  const settle = (outcome: Outcome, request: TlsProbeRequest): Promise<TlsProbeResult> => {
    if (outcome === 'hang') {
      return new Promise((_resolve, reject) => {
        request.signal.addEventListener('abort', () => reject(new TlsProbeError('ABORT_ERR', 'aborted')), { once: true });
      });
    }
    return outcome instanceof TlsProbeError ? Promise.reject(outcome) : Promise.resolve(outcome);
  };
  const probe: TlsProbe = (request) => {
    calls.push(request);
    if (request.signal.aborted) return Promise.reject(new TlsProbeError('ABORT_ERR', 'aborted'));
    if (request.verify) return settle(spec.strictByIp?.[request.ip] ?? spec.strict ?? handshake(leaf()), request);
    if (request.legacyCiphers) {
      const wanted = spec.legacy?.[request.minVersion as 'TLSv1' | 'TLSv1.1'] ?? 'refused';
      if (wanted === 'accepted') return Promise.resolve(handshake(null, { protocol: request.minVersion ?? null, authorized: false }));
      if (wanted === 'refused') return Promise.reject(peerVersionAlert());
      if (wanted === 'untestable') return Promise.reject(new TlsProbeError('ERR_SSL_NO_PROTOCOLS_AVAILABLE'));
      return Promise.reject(wanted);
    }
    return settle(spec.diagnostic ?? handshake(leaf(), { authorized: false }), request);
  };
  return { probe, calls };
}

// ---------------------------------------------------------------- HTTP falso (porta 80)

interface HttpSpec {
  status?: number;
  location?: string | string[];
  error?: ToolError | Error;
  hang?: boolean;
}

function fakeFetch(spec: HttpSpec = { status: 301, location: `https://${D}/` }, signal?: AbortSignal) {
  const calls: Array<{ url: string; options: Parameters<ToolContext['fetch']>[1] }> = [];
  const fetch: ToolContext['fetch'] = (url, options) => {
    calls.push({ url, options });
    if (spec.hang) {
      return new Promise((_resolve, reject) => {
        // como o safeFetch do pipeline, que já vem ligado ao sinal do prazo total
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    }
    if (spec.error) return Promise.reject(spec.error);
    return Promise.resolve({
      url,
      status: spec.status ?? 301,
      headers: spec.location === undefined ? {} : { location: spec.location },
      body: new Uint8Array(),
      truncated: false,
      redirects: [],
    });
  };
  return { fetch, calls };
}

interface RunOptions {
  spec?: FakeSpec;
  http?: HttpSpec;
  probe?: TlsProbe;
  addresses?: PublicAddress[];
  target?: string;
  domain?: string;
  controller?: AbortController;
  onCheck?: ToolContext['onCheck'];
  now?: number;
  timeoutMs?: number;
  fetch?: ToolContext['fetch'];
}

async function run(options: RunOptions = {}) {
  const fake = fakeProbe(options.spec ?? {});
  const controller = options.controller ?? new AbortController();
  const http = fakeFetch(options.http, controller.signal);
  const runner = createCertRunner({ probe: options.probe ?? fake.probe, ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}) });
  const context: ToolContext = {
    tool: 'cert',
    target: options.target ?? D,
    registrableDomain: options.domain ?? D,
    addresses: options.addresses ?? [PUBLIC],
    fetch: options.fetch ?? http.fetch,
    signal: controller.signal,
    now: () => new Date(options.now ?? NOW),
    ...(options.onCheck ? { onCheck: options.onCheck } : {}),
  };
  const output = await runner(context);
  const byId = (id: string): ToolCheck => {
    const found = output.checks.find((item) => item.id === id);
    assert.ok(found, `verificação ${id} presente`);
    return found;
  };
  return { output, byId, probeCalls: fake.calls, httpCalls: http.calls };
}

const statusOf = async (id: string, options: RunOptions): Promise<CheckStatus> => (await run(options)).byId(id).status;
const expiry = (endsIn: number): RunOptions => ({ spec: { strict: handshake(leaf({ endsIn })) } });

// ================================================================ perfeito e pesos

describe('cert: certificado perfeito', () => {
  it('tudo OK = 100 (A); ids na ordem; informativos fora da nota; CTA neutra', async () => {
    const { output, byId } = await run();
    assert.equal(output.score, 100);
    assert.equal(output.grade, 'A');
    assert.deepEqual(output.notVerified, []);
    assert.deepEqual(
      output.checks.map((item) => item.id),
      ['chain', 'name', 'validity', 'tls13', 'legacy', 'key', 'http_redirect', 'issuer', 'issued', 'signature', 'ocsp'],
    );
    for (const id of ['chain', 'name', 'validity', 'tls13', 'legacy', 'key', 'http_redirect']) {
      assert.equal(byId(id).status, 'ok', id);
    }
    for (const id of ['issuer', 'issued', 'signature', 'ocsp']) {
      assert.equal(byId(id).status, 'info', id);
      assert.equal(byId(id).weight, 0, id);
    }
    assert.deepEqual(output.cta, { label: 'Falar com especialista', href: '/contato' });
  });

  it('pesos da especificação somam 100', () => {
    assert.deepEqual(WEIGHTS, { chain: 30, name: 15, validity: 15, tls13: 10, legacy: 15, key: 10, http_redirect: 5 });
    assert.equal(Object.values(WEIGHTS).reduce((a, b) => a + b, 0), 100);
  });

  it('informativos trazem valores reais do certificado', async () => {
    const { byId } = await run({ spec: { strict: handshake(leaf({ hash: 'sha384' }), { ocspStapled: true }) } });
    assert.equal(byId('issuer').evidence, `CN=${D}`);
    assert.equal(byId('issued').evidence, 'Emitido em 2026-04-02; vence em 2026-08-30.');
    assert.equal(byId('signature').evidence, 'RSA com SHA-384');
    assert.ok(byId('ocsp').evidence.includes('entrega a resposta OCSP'));
  });

  it('sem OCSP grampeado, o informativo diz que não entregou (e não altera a nota)', async () => {
    const a = await run({ spec: { strict: handshake(leaf(), { ocspStapled: true }) } });
    const b = await run();
    assert.ok(b.byId('ocsp').evidence.includes('não entregou'));
    assert.equal(a.output.score, b.output.score);
  });
});

// ================================================================ validade

describe('cert: validade (limiares exatos)', () => {
  const cases: Array<[string, number, CheckStatus]> = [
    ['30 dias exatos', 30 * DAY, 'ok'],
    ['30 dias menos 1 segundo', 30 * DAY - 1000, 'partial'],
    ['90 dias', 90 * DAY, 'ok'],
    ['29 dias', 29 * DAY, 'partial'],
    ['8 dias exatos', 8 * DAY, 'partial'],
    ['8 dias menos 1 segundo', 8 * DAY - 1000, 'weak'],
    ['7 dias', 7 * DAY, 'weak'],
    ['1 dia', DAY, 'weak'],
    ['1 hora', 3_600_000, 'weak'],
    ['vence agora (nesta mesma hora)', 0, 'fail'],
    ['venceu há 1 segundo', -1000, 'fail'],
    ['venceu há 10 dias', -10 * DAY, 'fail'],
  ];
  for (const [name, endsIn, expected] of cases) {
    it(`${name} → ${expected}`, async () => {
      assert.equal(await statusOf('validity', expiry(endsIn)), expected);
    });
  }

  it('evidência e explicação trazem os dias reais', async () => {
    const { byId } = await run(expiry(9 * DAY + 3_600_000));
    assert.equal(byId('validity').status, 'partial');
    assert.ok(byId('validity').evidence.startsWith('Restam 9 dia(s)'));
    assert.ok(byId('validity').explanation.includes('vence em 9 dias'));
  });

  it('vencido: falha e nota F direto (teto 39), mesmo com todo o resto perfeito', async () => {
    const { output, byId } = await run({ spec: { strict: handshake(leaf({ endsIn: -DAY })) } });
    assert.equal(byId('validity').status, 'fail');
    assert.ok(byId('validity').evidence.includes('Vencido há 1 dia'));
    assert.equal(output.grade, 'F');
    assert.equal(output.score, F_SCORE_CAP);
  });

  it('ainda não válido: falha e F', async () => {
    const { output, byId } = await run({ spec: { strict: handshake(leaf({ startsIn: DAY, endsIn: 90 * DAY })) } });
    assert.equal(byId('validity').status, 'fail');
    assert.ok(byId('validity').evidence.includes('Ainda não é válido'));
    assert.equal(output.grade, 'F');
  });

  it('quase vencendo (weak) não força F: vale 20% do peso', async () => {
    const { output } = await run(expiry(5 * DAY));
    assert.equal(output.score, 88); // 100 - 15 (validade) + 3 (20% de 15)
    assert.equal(output.grade, 'B');
  });
});

// ================================================================ nome / SAN

describe('cert: nome do certificado (SAN)', () => {
  const cases: Array<[string, string[], string, CheckStatus]> = [
    ['SAN exato', [D], D, 'ok'],
    ['SAN com várias entradas', ['outro.com.br', D, `www.${D}`], D, 'ok'],
    ['curinga cobre um subdomínio', [`*.${D}`], `www.${D}`, 'ok'],
    ['curinga NÃO cobre o domínio raiz', [`*.${D}`], D, 'fail'],
    ['curinga NÃO cobre dois níveis', [`*.${D}`], `a.b.${D}`, 'fail'],
    ['certificado de outro domínio', ['outra-empresa.com.br'], D, 'fail'],
    ['só o www, testando o raiz', [`www.${D}`], D, 'fail'],
    ['subdomínio digitado e coberto', [`api.${D}`], `api.${D}`, 'ok'],
  ];
  for (const [name, san, target, expected] of cases) {
    it(`${name} → ${expected}`, async () => {
      const { byId } = await run({ target, spec: { strict: handshake(leaf({ san, cn: 'cn-que-nao-vale.test' })) } });
      assert.equal(byId('name').status, expected);
    });
  }

  it('sem SAN (só CN): falha, porque os navegadores modernos ignoram o CN', async () => {
    const { byId } = await run({ spec: { strict: handshake(leaf({ san: [], cn: D })) } });
    assert.equal(byId('name').status, 'fail');
    assert.ok(byId('name').evidence.includes('SAN'));
  });

  it('outro domínio leva F direto, mesmo com o resto perfeito', async () => {
    const { output, byId } = await run({ spec: { strict: handshake(leaf({ san: ['outra-empresa.com.br'] })) } });
    assert.equal(byId('name').status, 'fail');
    assert.ok(byId('name').evidence.includes('outra-empresa.com.br'));
    assert.equal(output.grade, 'F');
    assert.equal(output.score, F_SCORE_CAP);
  });

  it('a evidência lista os nomes do certificado, cortando listas enormes', async () => {
    const many = Array.from({ length: 25 }, (_, index) => `host${index}.exemplo.com.br`);
    const { byId } = await run({ spec: { strict: handshake(leaf({ san: [D, ...many] })) } });
    assert.ok(byId('name').evidence.length < 400);
    assert.ok(byId('name').evidence.includes('e mais 16'));
  });
});

// ================================================================ cadeia

describe('cert: cadeia de confiança', () => {
  const certError = (code: string) => new TlsProbeError(code);
  const cases: Array<[string, string, CheckStatus]> = [
    ['autoassinado', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'fail'],
    ['autoassinado na cadeia', 'SELF_SIGNED_CERT_IN_CHAIN', 'fail'],
    ['CA desconhecida', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'fail'],
    ['intermediário ausente', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'fail'],
    ['revogado', 'CERT_REVOKED', 'fail'],
    ['chave pequena demais', 'EE_KEY_TOO_SMALL', 'fail'],
    ['nome diferente (a cadeia em si é confiável)', 'ERR_TLS_CERT_ALTNAME_INVALID', 'ok'],
    ['vencido (a verificação para no primeiro erro)', 'CERT_HAS_EXPIRED', 'not_verified'],
    ['ainda não válido', 'CERT_NOT_YET_VALID', 'not_verified'],
  ];
  for (const [name, code, expected] of cases) {
    it(`${name} (${code}) → ${expected}`, async () => {
      assert.equal(await statusOf('chain', { spec: { strict: certError(code) } }), expected);
    });
  }

  it('erro que não é de certificado (ex.: ERR_QUALQUER_COISA) não vira cadeia: sem conexão TLS, é erro do contrato', async () => {
    await assert.rejects(
      run({ spec: { strict: new TlsProbeError('ERR_QUALQUER_COISA') } }),
      (error: unknown) => error instanceof ToolError && error.code === 'target_unreachable',
    );
  });

  it('falha de cadeia: mostra o motivo e continua lendo o certificado para os demais itens', async () => {
    const { byId, output } = await run({
      spec: { strict: certError('DEPTH_ZERO_SELF_SIGNED_CERT'), diagnostic: handshake(leaf(), { authorized: false }) },
    });
    assert.equal(byId('chain').status, 'fail');
    assert.ok(byId('chain').evidence.includes('autoassinado'));
    assert.equal(byId('name').status, 'ok');
    assert.equal(byId('validity').status, 'ok');
    assert.equal(byId('key').status, 'ok');
    assert.equal(output.score, 70); // só a cadeia (30) falha; autoassinado NÃO força F (a especificação só cita vencido e outro domínio)
    assert.equal(output.grade, 'C');
  });

  it('a sonda de diagnóstico NUNCA melhora a nota: ela só lê o certificado', async () => {
    const { byId, probeCalls } = await run({
      spec: { strict: certError('UNABLE_TO_GET_ISSUER_CERT_LOCALLY'), diagnostic: handshake(leaf(), { authorized: true }) },
    });
    assert.equal(byId('chain').status, 'fail');
    const diagnostic = probeCalls.find((call) => !call.verify && !call.legacyCiphers);
    assert.ok(diagnostic, 'houve sonda de diagnóstico');
    assert.equal(diagnostic.requestOcsp, true);
  });

  it('verificação falhou e o certificado não pôde ser lido: itens dependentes ficam não verificados', async () => {
    const { byId, output } = await run({ spec: { strict: certError('DEPTH_ZERO_SELF_SIGNED_CERT'), diagnostic: new TlsProbeError('ECONNRESET') } });
    for (const id of ['name', 'validity', 'tls13', 'key']) assert.equal(byId(id).status, 'not_verified', id);
    assert.equal(byId('chain').status, 'fail');
    assert.equal(byId('issuer').status, 'info');
    assert.ok(output.notVerified.includes('validity'));
  });

  it('vencido: cadeia não verificada, validade falha, F', async () => {
    const { byId, output } = await run({
      spec: { strict: certError('CERT_HAS_EXPIRED'), diagnostic: handshake(leaf({ endsIn: -3 * DAY }), { authorized: false }) },
    });
    assert.equal(byId('chain').status, 'not_verified');
    assert.equal(byId('validity').status, 'fail');
    assert.equal(output.grade, 'F');
    assert.equal(output.score, F_SCORE_CAP);
  });
});

// ================================================================ TLS 1.3 e versões antigas

describe('cert: TLS 1.3', () => {
  it('TLS 1.3 → ok', async () => {
    assert.equal(await statusOf('tls13', { spec: { strict: handshake(leaf(), { protocol: 'TLSv1.3' }) } }), 'ok');
  });
  it('só 1.2 → parcial, 95 de nota', async () => {
    const { byId, output } = await run({ spec: { strict: handshake(leaf(), { protocol: 'TLSv1.2', cipher: 'ECDHE-RSA-AES128-GCM-SHA256' }) } });
    assert.equal(byId('tls13').status, 'partial');
    assert.ok(byId('tls13').evidence.includes('TLSv1.2'));
    assert.equal(output.score, 95);
  });
  it('protocolo desconhecido do handshake → não verificado', async () => {
    assert.equal(await statusOf('tls13', { spec: { strict: handshake(leaf(), { protocol: null }) } }), 'not_verified');
  });
});

describe('cert: versões antigas (TLS 1.0 e 1.1)', () => {
  const run2 = (legacy: FakeSpec['legacy']) => run({ spec: { legacy } });
  it('as duas recusadas → ok', async () => {
    assert.equal((await run2({ TLSv1: 'refused', 'TLSv1.1': 'refused' })).byId('legacy').status, 'ok');
  });
  it('1.0 aceito → falha', async () => {
    const { byId, output } = await run2({ TLSv1: 'accepted', 'TLSv1.1': 'refused' });
    assert.equal(byId('legacy').status, 'fail');
    assert.ok(byId('legacy').evidence.includes('TLS 1.0: aceito'));
    assert.equal(output.score, 85);
  });
  it('1.1 aceito → falha', async () => {
    assert.equal((await run2({ TLSv1: 'refused', 'TLSv1.1': 'accepted' })).byId('legacy').status, 'fail');
  });
  it('as duas aceitas → falha', async () => {
    assert.equal((await run2({ TLSv1: 'accepted', 'TLSv1.1': 'accepted' })).byId('legacy').status, 'fail');
  });
  it('as duas não testáveis (OpenSSL local) → não verificado e fora da nota', async () => {
    const { byId, output } = await run2({ TLSv1: 'untestable', 'TLSv1.1': 'untestable' });
    assert.equal(byId('legacy').status, 'not_verified');
    assert.deepEqual(output.notVerified, ['legacy']);
    assert.equal(output.score, 100); // 85 pontos de 85 verificados
  });
  it('uma recusada e outra não testável → não verificado (não afirmamos "recusado")', async () => {
    assert.equal((await run2({ TLSv1: 'refused', 'TLSv1.1': 'untestable' })).byId('legacy').status, 'not_verified');
  });
  it('uma aceita e outra não testável → falha (aceitar já basta)', async () => {
    assert.equal((await run2({ TLSv1: 'accepted', 'TLSv1.1': 'untestable' })).byId('legacy').status, 'fail');
  });
  it('erro de rede na sonda → não verificado, nunca "recusado"', async () => {
    assert.equal(
      (await run2({ TLSv1: new TlsProbeError('ETIMEDOUT'), 'TLSv1.1': new TlsProbeError('ENETUNREACH') })).byId('legacy').status,
      'not_verified',
    );
  });

  describe('classificação do resultado de cada tentativa', () => {
    const err = (code: string) => ({ error: new TlsProbeError(code) });
    const table: Array<[string, Parameters<typeof classifyLegacyProbe>[1], LegacyOutcome]> = [
      ['alerta de versão RECEBIDO do servidor (código e mensagem do alerta)', { error: peerVersionAlert() }, 'refused'],
      ['mesmo código sem a mensagem de alerta (origem não comprovada)', err('ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION'), 'untestable'],
      ['mensagem de alerta com outro código', { error: new TlsProbeError('ERR_UNKNOWN', 'tlsv1 alert protocol version') }, 'untestable'],
      ['ERR_SSL_UNSUPPORTED_PROTOCOL (o OpenSSL LOCAL também gera)', err('ERR_SSL_UNSUPPORTED_PROTOCOL'), 'untestable'],
      ['segurança insuficiente (alerta que não é de versão)', err('ERR_SSL_TLSV1_ALERT_INSUFFICIENT_SECURITY'), 'untestable'],
      ['falha de handshake / cifra incompatível', err('ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE'), 'untestable'],
      ['sem cifra compartilhada (local)', err('ERR_SSL_NO_CIPHERS_AVAILABLE'), 'untestable'],
      ['erro interno do servidor', err('ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR'), 'untestable'],
      ['conexão derrubada no handshake (pode ser WAF ou rede)', err('ECONNRESET'), 'untestable'],
      ['EPIPE', err('EPIPE'), 'untestable'],
      ['OpenSSL local sem protocolos', err('ERR_SSL_NO_PROTOCOLS_AVAILABLE'), 'untestable'],
      ['tempo esgotado', err('ETIMEDOUT'), 'untestable'],
      ['conexão recusada', err('ECONNREFUSED'), 'untestable'],
      ['rede inalcançável', err('ENETUNREACH'), 'untestable'],
      ['erro desconhecido', err('ERR_UNKNOWN'), 'untestable'],
      ['aborto', err('ABORT_ERR'), 'untestable'],
    ];
    for (const [name, outcome, expected] of table) {
      it(`${name} → ${expected}`, () => assert.equal(classifyLegacyProbe('TLSv1', outcome), expected));
    }
    it('handshake concluído na versão pedida → aceita', () => {
      assert.equal(classifyLegacyProbe('TLSv1', { result: handshake(null, { protocol: 'TLSv1' }) }), 'accepted');
      assert.equal(classifyLegacyProbe('TLSv1.1', { result: handshake(null, { protocol: 'TLSv1.1' }) }), 'accepted');
    });
    it('handshake concluído em OUTRA versão → não testável (não é prova)', () => {
      assert.equal(classifyLegacyProbe('TLSv1', { result: handshake(null, { protocol: 'TLSv1.2' }) }), 'untestable');
    });
  });

  it('as sondas de versão pedem exatamente TLS 1.0 e 1.1, com cifras antigas, ao IP escolhido, sem verificação de confiança', async () => {
    const { probeCalls } = await run();
    const legacy = probeCalls.filter((call) => call.legacyCiphers);
    assert.deepEqual(legacy.map((call) => [call.minVersion, call.maxVersion]).sort(), [
      ['TLSv1', 'TLSv1'],
      ['TLSv1.1', 'TLSv1.1'],
    ]);
    for (const call of legacy) {
      assert.equal(call.verify, false);
      assert.equal(call.ip, PUBLIC.ip);
      assert.equal(call.hostname, D);
    }
  });
});

// ================================================================ chave

describe('cert: chave pública', () => {
  const cases: Array<[string, KeyKind, CheckStatus, string]> = [
    ['RSA 2048', 'rsa2048', 'ok', 'RSA de 2048 bits'],
    ['RSA 1024', 'rsa1024', 'fail', 'RSA de 1024 bits'],
    ['ECDSA P-256', 'ec256', 'ok', 'ECDSA de 256 bits'],
    ['ECDSA P-384', 'ec384', 'ok', 'ECDSA de 384 bits'],
    ['ECDSA P-224', 'ec224', 'fail', 'ECDSA de 224 bits'],
  ];
  for (const [name, key, expected, evidence] of cases) {
    it(`${name} → ${expected}`, async () => {
      const { byId } = await run({ spec: { strict: handshake(leaf({ key })) } });
      assert.equal(byId('key').status, expected);
      assert.ok(byId('key').evidence.startsWith(evidence), byId('key').evidence);
    });
  }
  it('assinatura ECDSA aparece no informativo', async () => {
    const { byId } = await run({ spec: { strict: handshake(leaf({ key: 'ec256' })) } });
    assert.equal(byId('signature').evidence, 'ECDSA com SHA-256');
  });
  it('assinatura SHA-1 é sinalizada no informativo, sem alterar a nota', async () => {
    const sha1 = await run({ spec: { strict: handshake(leaf({ hash: 'sha1' })) } });
    assert.equal(sha1.byId('signature').evidence, 'RSA com SHA-1');
    assert.ok(sha1.byId('signature').explanation.includes('SHA-1'));
    assert.equal(sha1.output.score, 100);
  });
  it('sem o certificado, chave e nome ficam não verificados', async () => {
    const { byId } = await run({ spec: { strict: handshake(null) } });
    assert.equal(byId('key').status, 'not_verified');
    assert.equal(byId('name').status, 'not_verified');
    assert.equal(byId('validity').status, 'not_verified');
  });
  it('certificado ilegível (DER inválido) não derruba nada: itens não verificados', async () => {
    const { byId, output } = await run({ spec: { strict: handshake(null, { certificate: new Uint8Array([1, 2, 3, 4]) }) } });
    assert.equal(byId('key').status, 'not_verified');
    assert.equal(byId('issuer').status, 'info');
    assert.equal(typeof output.score, 'number');
  });
});

// ================================================================ HTTP → HTTPS

describe('cert: HTTP vira HTTPS (sem seguir o redirecionamento)', () => {
  const cases: Array<[string, HttpSpec, CheckStatus]> = [
    ['301 para https do mesmo host', { status: 301, location: `https://${D}/` }, 'ok'],
    ['308 para https do mesmo host', { status: 308, location: `https://${D}/` }, 'ok'],
    ['301 para https do mesmo host com caminho', { status: 301, location: `https://${D}/inicio?x=1` }, 'ok'],
    ['301 com Location relativo (vira http: falha)', { status: 301, location: '/inicio' }, 'fail'],
    ['301 para o www do mesmo domínio', { status: 301, location: `https://www.${D}/` }, 'ok'],
    ['301 para https de OUTRO domínio', { status: 301, location: 'https://outra-empresa.com.br/' }, 'partial'],
    ['302 para https do mesmo host', { status: 302, location: `https://${D}/` }, 'partial'],
    ['307 para https do mesmo host', { status: 307, location: `https://${D}/` }, 'partial'],
    ['303 para https do mesmo host', { status: 303, location: `https://${D}/` }, 'partial'],
    ['302 para https de outro domínio', { status: 302, location: 'https://outra-empresa.com.br/' }, 'partial'],
    ['301 para http (continua inseguro)', { status: 301, location: `http://www.${D}/` }, 'fail'],
    ['301 sem Location', { status: 301 }, 'fail'],
    ['200 sem redirecionamento', { status: 200 }, 'fail'],
    ['404 sem redirecionamento', { status: 404 }, 'fail'],
    ['500 sem redirecionamento', { status: 500 }, 'fail'],
    ['Location em lista usa o primeiro', { status: 301, location: [`https://${D}/`, 'http://x.test/'] }, 'ok'],
    ['esquema estranho no destino', { status: 301, location: 'ftp://exemplo.com.br/' }, 'fail'],
    ['Location inválido', { status: 301, location: 'http://[::1' }, 'fail'],
  ];
  for (const [name, http, expected] of cases) {
    it(`${name} → ${expected}`, async () => {
      assert.equal(await statusOf('http_redirect', { http }), expected);
    });
  }

  it('NUNCA segue o redirecionamento: uma única consulta, a http://<alvo>/, com followRedirects:false e sem corpo', async () => {
    const { httpCalls } = await run({ http: { status: 301, location: 'https://servidor-malicioso.test/' } });
    assert.equal(httpCalls.length, 1);
    assert.equal(httpCalls[0].url, `http://${D}/`);
    assert.equal(httpCalls[0].options?.followRedirects, false);
    assert.equal(httpCalls[0].options?.maxBytes, 0);
    assert.equal(httpCalls[0].options?.method, 'GET');
    assert.equal(httpCalls[0].options?.timeoutMs, 5000);
  });

  it('destino cross-host não é visitado nem resolvido (nenhuma outra chamada a fetch)', async () => {
    const { httpCalls, probeCalls } = await run({ http: { status: 302, location: 'https://interno.exemplo.test/admin' } });
    assert.equal(httpCalls.length, 1);
    assert.ok(probeCalls.every((call) => call.hostname === D));
  });

  it('a evidência traz o destino sem parâmetros', async () => {
    const { byId } = await run({ http: { status: 301, location: `https://${D}/a?token=SEGREDO` } });
    assert.equal(byId('http_redirect').evidence, `HTTP 301 → https://${D}/a`);
    assert.equal(JSON.stringify(byId('http_redirect')).includes('SEGREDO'), false);
  });

  it('porta 80 fechada ou fora do ar → não verificado (e não derruba o resto)', async () => {
    const { byId, output } = await run({ http: { error: new ToolError('target_unreachable') } });
    assert.equal(byId('http_redirect').status, 'not_verified');
    assert.ok(output.notVerified.includes('http_redirect'));
    assert.equal(output.score, 100);
  });

  it('tempo esgotado em HTTP → não verificado', async () => {
    assert.equal(await statusOf('http_redirect', { http: { error: new ToolError('target_timeout') } }), 'not_verified');
  });

  it('destino bloqueado pelo anti-SSRF (IP privado) → não verificado, sem expor nada', async () => {
    const { byId } = await run({ http: { error: new ToolError('private_target') } });
    assert.equal(byId('http_redirect').status, 'not_verified');
    assert.equal(byId('http_redirect').evidence.includes('private'), false);
  });
});

// ================================================================ nota proporcional

describe('cert: nota proporcional aos pesos verificados', () => {
  it('só a cadeia falha: 70 (C)', async () => {
    const { output } = await run({ spec: { strict: new TlsProbeError('UNABLE_TO_GET_ISSUER_CERT_LOCALLY') } });
    assert.equal(output.score, 70);
    assert.equal(output.grade, 'C');
    assert.deepEqual(output.cta, { label: 'Corrigir estes alertas com um especialista', href: '/contato' });
  });

  it('item não verificado sai do cálculo (não vale 0 nem 100)', async () => {
    const { output } = await run({ http: { error: new ToolError('target_unreachable') }, spec: { legacy: { TLSv1: 'untestable', 'TLSv1.1': 'untestable' } } });
    assert.deepEqual(output.notVerified.sort(), ['http_redirect', 'legacy']);
    assert.equal(output.score, 100); // 80 de 80
  });

  it('limiares do conceito: 90 = A, 75 = B', async () => {
    const a = await run({ spec: { strict: handshake(leaf(), { protocol: 'TLSv1.2' }) }, http: { status: 302, location: `https://${D}/` } });
    assert.equal(a.output.score, 93); // 100 - 5 (TLS 1.2) - 2,5 (redirect 302) = 92,5 → 93
    assert.equal(a.output.grade, 'A');
    const b = await run({ spec: { legacy: { TLSv1: 'accepted' }, strict: handshake(leaf(), { protocol: 'TLSv1.2' }) }, http: { status: 302, location: `https://${D}/` } });
    assert.equal(b.output.score, 78); // 92,5 - 15 = 77,5 → 78
    assert.equal(b.output.grade, 'B');
  });

  it('vencido/outro domínio: score nunca passa de 39, mesmo se o cálculo desse mais', async () => {
    const { output } = await run({ spec: { strict: handshake(leaf({ san: ['outra-empresa.com.br'] })) } });
    assert.equal(output.score, F_SCORE_CAP);
    assert.equal(output.grade, 'F');
  });

  it('vencido com nota natural já baixa não é "aumentado" pelo teto', async () => {
    const { output } = await run({
      spec: {
        strict: handshake(leaf({ endsIn: -DAY, key: 'rsa1024' }), { protocol: 'TLSv1.2' }),
        legacy: { TLSv1: 'accepted', 'TLSv1.1': 'accepted' },
      },
      http: { status: 200 },
    });
    assert.ok((output.score ?? 100) <= F_SCORE_CAP);
    assert.equal(output.grade, 'F');
  });

  it('só a cadeia foi verificada (ok): a nota vale só o que foi verificado = 100', async () => {
    const { output } = await run({
      spec: {
        strict: new TlsProbeError('ERR_TLS_CERT_ALTNAME_INVALID'),
        diagnostic: new TlsProbeError('ECONNRESET'),
        legacy: { TLSv1: 'untestable', 'TLSv1.1': 'untestable' },
      },
      http: { error: new ToolError('target_unreachable') },
    });
    assert.equal(output.score, 100);
    assert.deepEqual(output.notVerified.sort(), ['http_redirect', 'key', 'legacy', 'name', 'tls13', 'validity']);
  });

  it('nada pôde ser verificado: sem nota e sem conceito (nunca um número inventado)', async () => {
    const { output } = await run({
      spec: {
        strict: new TlsProbeError('CERT_HAS_EXPIRED'),
        diagnostic: new TlsProbeError('ECONNRESET'),
        legacy: { TLSv1: 'untestable', 'TLSv1.1': 'untestable' },
      },
      http: { error: new ToolError('target_unreachable') },
    });
    assert.equal(output.score, null);
    assert.equal(output.grade, null);
    assert.equal('cta' in output, false);
  });
});

// ================================================================ conexão: IPs, pinning, erros

describe('cert: conexão só aos IPs validados (pinning)', () => {
  it('conecta apenas aos endereços recebidos do pipeline, com o domínio como nome (SNI)', async () => {
    const { probeCalls } = await run({ addresses: [{ ip: '203.0.113.9', family: 4 }, PUBLIC] });
    assert.ok(probeCalls.length >= 3);
    const ips = new Set(probeCalls.map((call) => call.ip));
    assert.deepEqual([...ips], ['203.0.113.9']); // o primeiro respondeu; as demais sondas usam o MESMO IP
    for (const call of probeCalls) assert.equal(call.hostname, D);
  });

  it('IP que não responde: tenta o próximo, e só entre os validados', async () => {
    const { probeCalls, output } = await run({
      addresses: [{ ip: '203.0.113.1', family: 4 }, { ip: '203.0.113.2', family: 4 }],
      spec: { strictByIp: { '203.0.113.1': new TlsProbeError('ECONNREFUSED') } },
    });
    assert.equal(output.score, 100);
    const strictIps = probeCalls.filter((call) => call.verify).map((call) => call.ip);
    assert.deepEqual(strictIps, ['203.0.113.1', '203.0.113.2']);
    const otherIps = new Set(probeCalls.filter((call) => !call.verify).map((call) => call.ip));
    assert.deepEqual([...otherIps], ['203.0.113.2']);
  });

  it('considera no máximo 4 endereços', async () => {
    const addresses: PublicAddress[] = Array.from({ length: 6 }, (_, index) => ({ ip: `203.0.113.${index + 1}`, family: 4 as const }));
    const strictByIp = Object.fromEntries(addresses.map((address) => [address.ip, new TlsProbeError('ECONNREFUSED')]));
    const fake = fakeProbe({ strictByIp });
    await assert.rejects(
      run({ addresses, probe: fake.probe }),
      (error: unknown) => error instanceof ToolError && error.code === 'target_unreachable',
    );
    assert.deepEqual(fake.calls.map((call) => call.ip), ['203.0.113.1', '203.0.113.2', '203.0.113.3', '203.0.113.4']);
  });

  it('sem endereços validados: não conecta a nada', async () => {
    const fake = fakeProbe({});
    await assert.rejects(run({ addresses: [], probe: fake.probe }), (error: unknown) => error instanceof ToolError && error.code === 'domain_not_found');
    assert.equal(fake.calls.length, 0);
  });

  it('o primeiro handshake é sempre o de verificação ligada; verificação desligada só em sondas que não decidem confiança', async () => {
    const { probeCalls } = await run({ spec: { strict: new TlsProbeError('DEPTH_ZERO_SELF_SIGNED_CERT') } });
    assert.equal(probeCalls[0].verify, true);
    for (const call of probeCalls.filter((item) => !item.verify)) {
      assert.ok(call.legacyCiphers === true || (call.minVersion === undefined && call.maxVersion === undefined), 'diagnóstico ou versão antiga');
    }
  });

  it('cada sonda usa o prazo de 5 s da especificação (e aceita outro valor injetado)', async () => {
    const a = await run();
    assert.ok(a.probeCalls.every((call) => call.timeoutMs === 5000));
    const b = await run({ timeoutMs: 1234 });
    assert.ok(b.probeCalls.every((call) => call.timeoutMs === 1234));
    assert.equal(b.httpCalls[0].options?.timeoutMs, 1234);
  });

  it('conexão derrubada uma vez no handshake principal: uma nova tentativa no mesmo IP resolve', async () => {
    let attempts = 0;
    const base = fakeProbe({});
    const probe: TlsProbe = (request) => {
      if (request.verify && attempts++ === 0) return Promise.reject(new TlsProbeError('ECONNRESET'));
      return base.probe(request);
    };
    const { output } = await run({ probe });
    assert.equal(output.score, 100);
    assert.equal(attempts, 2);
  });

  it('derrubada duas vezes: erro do contrato (sem terceira tentativa)', async () => {
    let attempts = 0;
    const probe: TlsProbe = (request) => {
      if (request.verify) attempts += 1;
      return Promise.reject(new TlsProbeError('ECONNRESET'));
    };
    await assert.rejects(run({ probe }), (error: unknown) => error instanceof ToolError && error.code === 'target_unreachable');
    assert.equal(attempts, 2);
  });

  it('timeout NÃO é repetido (gastaria o prazo)', async () => {
    let attempts = 0;
    const probe: TlsProbe = () => {
      attempts += 1;
      return Promise.reject(new TlsProbeError('ETIMEDOUT'));
    };
    await assert.rejects(run({ probe }), (error: unknown) => error instanceof ToolError && error.code === 'target_timeout');
    assert.equal(attempts, 1);
  });

  it('reset nas sondas de versão antiga NÃO é repetido e NÃO prova recusa: não verificado', async () => {
    const base = fakeProbe({ legacy: { TLSv1: new TlsProbeError('ECONNRESET'), 'TLSv1.1': new TlsProbeError('ECONNRESET') } });
    const { byId } = await run({ probe: base.probe });
    assert.equal(byId('legacy').status, 'not_verified');
    assert.equal(base.calls.filter((call) => call.legacyCiphers).length, 2);
  });

  const ambiguous: Array<[string, TlsProbeError]> = [
    ['ERR_SSL_UNSUPPORTED_PROTOCOL gerado pelo OpenSSL local', new TlsProbeError('ERR_SSL_UNSUPPORTED_PROTOCOL', 'unsupported protocol')],
    ['OpenSSL local sem protocolos', new TlsProbeError('ERR_SSL_NO_PROTOCOLS_AVAILABLE', 'no protocols available')],
    ['falha de handshake (cifra incompatível)', new TlsProbeError('ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE', 'sslv3 alert handshake failure')],
    ['segurança insuficiente', new TlsProbeError('ERR_SSL_TLSV1_ALERT_INSUFFICIENT_SECURITY', 'insufficient security')],
    ['erro interno do servidor', new TlsProbeError('ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR', 'internal error')],
    ['falha genérica', new TlsProbeError('ERR_UNKNOWN', 'erro qualquer')],
    ['reset de conexão', new TlsProbeError('ECONNRESET', 'read ECONNRESET')],
    ['tempo esgotado', new TlsProbeError('ETIMEDOUT', 'timeout')],
  ];
  for (const [name, error] of ambiguous) {
    it(`TLS antigo: ${name} nas duas versões → NUNCA ok: não verificado e fora da nota`, async () => {
      const { byId, output } = await run({ spec: { legacy: { TLSv1: error, 'TLSv1.1': error } } });
      assert.equal(byId('legacy').status, 'not_verified');
      assert.ok(byId('legacy').evidence.includes('não testado'));
      assert.deepEqual(output.notVerified, ['legacy']);
    });
    it(`TLS antigo: ${name} em UMA versão e alerta real na outra → não verificado`, async () => {
      assert.equal((await run({ spec: { legacy: { TLSv1: error, 'TLSv1.1': 'refused' } } })).byId('legacy').status, 'not_verified');
      assert.equal((await run({ spec: { legacy: { TLSv1: 'refused', 'TLSv1.1': error } } })).byId('legacy').status, 'not_verified');
    });
  }

  it('erro ambíguo em uma versão não esconde a outra aceita: continua falha', async () => {
    const { byId } = await run({ spec: { legacy: { TLSv1: new TlsProbeError('ECONNRESET'), 'TLSv1.1': 'accepted' } } });
    assert.equal(byId('legacy').status, 'fail');
  });

  const failures: Array<[string, string, string]> = [
    ['tempo esgotado', 'ETIMEDOUT', 'target_timeout'],
    ['conexão recusada', 'ECONNREFUSED', 'target_unreachable'],
    ['conexão derrubada', 'ECONNRESET', 'target_unreachable'],
    ['servidor sem TLS (resposta que não é TLS)', 'ERR_SSL_WRONG_VERSION_NUMBER', 'target_unreachable'],
  ];
  for (const [name, code, expected] of failures) {
    it(`sem conexão TLS em nenhum IP (${name}) → erro do contrato ${expected}`, async () => {
      await assert.rejects(
        run({ spec: { strict: new TlsProbeError(code) } }),
        (error: unknown) => error instanceof ToolError && error.code === expected,
      );
    });
  }
});

// ================================================================ abort e prazo

describe('cert: abort e prazo', () => {
  it('sinal já abortado: não abre nenhuma conexão', async () => {
    const controller = new AbortController();
    controller.abort();
    const fake = fakeProbe({});
    await assert.rejects(run({ controller, probe: fake.probe }), (error: unknown) => error instanceof ToolError && error.code === 'target_timeout');
    assert.equal(fake.calls.length, 0);
  });

  it('abort durante o handshake principal: encerra com target_timeout', async () => {
    const controller = new AbortController();
    const pending = run({ controller, spec: { strict: 'hang' } });
    pending.catch(() => {});
    setTimeout(() => controller.abort(), 20);
    await assert.rejects(pending, (error: unknown) => error instanceof ToolError && error.code === 'target_timeout');
  });

  it('abort durante as sondas paralelas: encerra com target_timeout e nenhuma sonda continua depois', async () => {
    const controller = new AbortController();
    const pending = run({ controller, http: { hang: true } });
    pending.catch(() => {});
    setTimeout(() => controller.abort(), 30);
    await assert.rejects(pending, (error: unknown) => error instanceof ToolError && error.code === 'target_timeout');
  });

  it('abort passa o MESMO sinal a toda sonda', async () => {
    const controller = new AbortController();
    const fake = fakeProbe({});
    await run({ controller, probe: fake.probe });
    assert.ok(fake.calls.every((call) => call.signal === controller.signal));
  });

  it('pelo pipeline, o prazo total derruba o runner: 504 e o sinal chega às sondas', async () => {
    const clock = { ms: 0 };
    let seen: AbortSignal | undefined;
    const runner = createCertRunner({
      probe: (request) => {
        seen = request.signal;
        return new Promise(() => {}); // pendurada: só o prazo total encerra
      },
    });
    const { deps } = makeDeps(clock, { totalTimeoutMs: 60, runners: { cert: runner } });
    const response = await post(deps, { target: D }, { tool: 'cert' });
    assert.equal(response.status, 504);
    assert.equal(seen?.aborted, true);
  });
});

// ================================================================ pipeline: anti-SSRF e contrato

describe('cert: pelo pipeline (anti-SSRF e contrato)', () => {
  const clock = () => ({ ms: NOW });

  it('resultado passa na conferência do contrato', async () => {
    const fake = fakeProbe({});
    const { deps } = makeDeps(clock(), {
      runners: { cert: createCertRunner({ probe: fake.probe }) },
      safeFetch: async (url) => ({ url, status: 301, headers: { location: `https://${D}/` }, body: new Uint8Array(), truncated: false, redirects: [] }),
    });
    const response = await post(deps, { target: D }, { tool: 'cert' });
    assert.equal(response.status, 200);
    const result = resultOf(response);
    assert.equal(result.tool, 'cert');
    assert.equal(result.score, 100);
  });

  it('o pipeline entrega ao runner exatamente os IPs que validou', async () => {
    const fake = fakeProbe({});
    const { deps } = makeDeps(clock(), {
      runners: { cert: createCertRunner({ probe: fake.probe }) },
      resolve: async () => ['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946'],
      safeFetch: async (url) => ({ url, status: 301, headers: { location: `https://${D}/` }, body: new Uint8Array(), truncated: false, redirects: [] }),
    });
    await post(deps, { target: D }, { tool: 'cert' });
    const strict = fake.calls.filter((call) => call.verify);
    assert.equal(strict[0].ip, '93.184.216.34');
    assert.equal(strict[0].family, 4);
  });

  for (const [name, ips] of [
    ['IP privado', ['10.0.0.5']],
    ['loopback', ['127.0.0.1']],
    ['metadados de nuvem', ['169.254.169.254']],
    ['CGNAT', ['100.64.0.1']],
    ['público misturado com privado', ['93.184.216.34', '192.168.0.10']],
    ['IPv6 loopback', ['::1']],
  ] as Array<[string, string[]]>) {
    it(`${name}: 422 e NENHUMA conexão TLS nem HTTP é aberta`, async () => {
      const fake = fakeProbe({});
      let safeFetchCalls = 0;
      const { deps } = makeDeps(clock(), {
        runners: { cert: createCertRunner({ probe: fake.probe }) },
        resolve: async () => ips,
        safeFetch: async () => {
          safeFetchCalls += 1;
          throw new Error('não deveria chamar');
        },
      });
      const response = await post(deps, { target: D }, { tool: 'cert' });
      assert.equal(response.status, 422);
      assert.equal(errorOf(response).code, 'private_target');
      assert.equal(fake.calls.length, 0);
      assert.equal(safeFetchCalls, 0);
    });
  }

  it('domínio inexistente: 404 sem conexão', async () => {
    const fake = fakeProbe({});
    const { deps } = makeDeps(clock(), {
      runners: { cert: createCertRunner({ probe: fake.probe }) },
      resolve: async () => {
        throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' });
      },
    });
    const response = await post(deps, { target: D }, { tool: 'cert' });
    assert.equal(response.status, 404);
    assert.equal(fake.calls.length, 0);
  });

  it('cache de 10 min: a segunda chamada não abre conexões novas', async () => {
    const fake = fakeProbe({});
    const { deps } = makeDeps(clock(), {
      runners: { cert: createCertRunner({ probe: fake.probe }) },
      safeFetch: async (url) => ({ url, status: 301, headers: { location: `https://${D}/` }, body: new Uint8Array(), truncated: false, redirects: [] }),
    });
    await post(deps, { target: D }, { tool: 'cert' });
    const first = fake.calls.length;
    const second = await post(deps, { target: D }, { tool: 'cert' });
    assert.equal(resultOf(second).cached, true);
    assert.equal(fake.calls.length, first);
  });
});

// ================================================================ servidores TLS reais (127.0.0.1, sem rede externa)

interface LocalServer {
  port: number;
  sni: string[];
  close: () => Promise<void>;
}

const servers: LocalServer[] = [];
const netServers: net.Server[] = [];
const openSockets = new Set<net.Socket>();

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  // Se algum teste deixou socket aberto, o teste dele já falhou; aqui só evitamos travar a suíte.
  for (const socket of openSockets) socket.destroy();
  openSockets.clear();
  for (const server of netServers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function startTlsServer(
  certificate: IssuedCertificate,
  options: tls.TlsOptions = {},
  onOcspRequest?: (callback: (error: Error | null, response?: Buffer) => void) => void,
): Promise<LocalServer> {
  const sni: string[] = [];
  const server = tls.createServer({
    key: certificate.keyPem,
    cert: certificate.pem,
    SNICallback: (servername, callback) => {
      sni.push(servername);
      callback(null, tls.createSecureContext({ key: certificate.keyPem, cert: certificate.pem }));
    },
    ...options,
  });
  server.on('secureConnection', (socket) => socket.end());
  server.on('tlsClientError', () => {});
  if (onOcspRequest) server.on('OCSPRequest', (_cert, _issuer, callback) => onOcspRequest(callback));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  const local: LocalServer = {
    port,
    sni,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        // fecha conexões pendentes para não segurar o teste
        (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
      }),
  };
  servers.push(local);
  return local;
}

const LOCAL: PublicAddress = { ip: '127.0.0.1', family: 4 };
const REAL_NOW = () => Date.now();

function realLeaf(options: LeafOptions & { signedBy?: { commonName: string; key: ReturnType<typeof keyOf> } } = {}): IssuedCertificate {
  return leaf({
    ...options,
    base: Date.now(),
    issuer: options.signedBy ?? options.issuer,
    // meio dia a mais: "restam N dias" fica estável mesmo que o teste demore alguns segundos
    endsIn: options.endsIn ?? 90 * DAY + 12 * 3_600_000,
    startsIn: options.startsIn ?? -DAY,
  });
}

const CA_KEY = () => keyOf('ec256');
function localCa(): IssuedCertificate {
  return issueCertificate({
    commonName: 'CA de teste Underbug',
    key: CA_KEY(),
    ca: true,
    notBefore: new Date(Date.now() - 30 * DAY),
    notAfter: new Date(Date.now() + 365 * DAY),
  });
}
const signedByCa = { commonName: 'CA de teste Underbug', key: CA_KEY() };

async function runReal(server: LocalServer, options: { ca?: string; http?: HttpSpec; timeoutMs?: number; controller?: AbortController; addresses?: PublicAddress[] } = {}) {
  const controller = options.controller ?? new AbortController();
  const http = fakeFetch(options.http, controller.signal);
  const probe = createTlsProbe({ port: server.port, ...(options.ca ? { ca: options.ca } : {}) });
  const runner = createCertRunner({ probe, timeoutMs: options.timeoutMs ?? 3000 });
  const context: ToolContext = {
    tool: 'cert',
    target: D,
    registrableDomain: D,
    addresses: options.addresses ?? [LOCAL],
    fetch: http.fetch,
    signal: controller.signal,
    now: () => new Date(REAL_NOW()),
  };
  const output = await runner(context);
  const byId = (id: string) => {
    const found = output.checks.find((item) => item.id === id);
    assert.ok(found, id);
    return found;
  };
  return { output, byId };
}

describe('cert: handshake real contra servidores TLS locais', { timeout: 60_000 }, () => {
  it('cadeia confiável + nome + validade + TLS 1.3 + versões antigas recusadas + chave: 100 (A), SNI e pinning reais', async () => {
    const ca = localCa();
    const server = await startTlsServer(realLeaf({ signedBy: signedByCa }));
    const { output, byId } = await runReal(server, { ca: ca.pem });
    for (const id of ['chain', 'name', 'validity', 'tls13', 'legacy', 'key', 'http_redirect']) assert.equal(byId(id).status, 'ok', `${id}: ${byId(id).evidence}`);
    assert.equal(output.score, 100);
    assert.equal(output.grade, 'A');
    assert.deepEqual(server.sni.slice(0, 1), [D], 'o SNI enviado é o nome do domínio, não o IP');
    assert.ok(byId('legacy').evidence.includes('TLS 1.0: recusado'));
    assert.ok(byId('legacy').evidence.includes('TLS 1.1: recusado'));
    assert.ok(byId('validity').evidence.startsWith('Restam 90 dia(s)'), byId('validity').evidence);
  });

  it('pinning: o IP vem do pipeline, não do DNS (o nome do domínio nem precisa resolver)', async () => {
    const ca = localCa();
    const server = await startTlsServer(realLeaf({ signedBy: signedByCa }));
    // O servidor só existe em 127.0.0.1; se a sonda resolvesse o nome por DNS, jamais chegaria aqui.
    const { byId } = await runReal(server, { ca: ca.pem });
    assert.equal(byId('chain').status, 'ok');
  });

  it('primeiro IP fechado: cai para o próximo IP validado', async () => {
    const ca = localCa();
    const server = await startTlsServer(realLeaf({ signedBy: signedByCa }));
    const { output } = await runReal(server, { ca: ca.pem, addresses: [{ ip: '127.0.0.2', family: 4 }, LOCAL] });
    assert.equal(output.score, 100);
  });

  it('servidor só com TLS 1.2: TLS 1.3 parcial (95)', async () => {
    const ca = localCa();
    const server = await startTlsServer(realLeaf({ signedBy: signedByCa }), { maxVersion: 'TLSv1.2' });
    const { output, byId } = await runReal(server, { ca: ca.pem });
    assert.equal(byId('tls13').status, 'partial');
    assert.equal(byId('legacy').status, 'ok');
    assert.equal(output.score, 95);
  });

  it('servidor que ainda aceita TLS 1.0 e 1.1: versões antigas = falha (85)', async () => {
    const ca = localCa();
    const server = await startTlsServer(realLeaf({ signedBy: signedByCa }), { minVersion: 'TLSv1', maxVersion: 'TLSv1.3', ciphers: 'ALL:@SECLEVEL=0' });
    const { output, byId } = await runReal(server, { ca: ca.pem });
    assert.equal(byId('legacy').status, 'fail', byId('legacy').evidence);
    assert.ok(byId('legacy').evidence.includes('TLS 1.0: aceito'));
    assert.ok(byId('legacy').evidence.includes('TLS 1.1: aceito'));
    assert.equal(output.score, 85);
  });

  it('autoassinado (sem CA confiável): cadeia falha, o resto é lido pela sonda de diagnóstico (70, C)', async () => {
    const server = await startTlsServer(realLeaf());
    const { output, byId } = await runReal(server);
    assert.equal(byId('chain').status, 'fail');
    assert.ok(byId('chain').evidence.includes('autoassinado'), byId('chain').evidence);
    assert.equal(byId('name').status, 'ok');
    assert.equal(byId('validity').status, 'ok');
    assert.equal(byId('key').status, 'ok');
    assert.equal(output.score, 70);
    assert.equal(output.grade, 'C');
  });

  it('certificado de outro domínio (cadeia confiável): nome falha, cadeia ok, F direto', async () => {
    const ca = localCa();
    const server = await startTlsServer(realLeaf({ signedBy: signedByCa, san: ['outra-empresa.com.br'], cn: 'outra-empresa.com.br' }));
    const { output, byId } = await runReal(server, { ca: ca.pem });
    assert.equal(byId('chain').status, 'ok');
    assert.equal(byId('name').status, 'fail');
    assert.equal(output.grade, 'F');
    assert.equal(output.score, F_SCORE_CAP);
  });

  it('certificado vencido de verdade: validade falha, F direto', async () => {
    const ca = localCa();
    const server = await startTlsServer(realLeaf({ signedBy: signedByCa, startsIn: -60 * DAY, endsIn: -DAY }));
    const { output, byId } = await runReal(server, { ca: ca.pem });
    assert.equal(byId('chain').status, 'not_verified');
    assert.equal(byId('validity').status, 'fail');
    assert.ok(byId('validity').evidence.startsWith('Vencido há 1 dia'), byId('validity').evidence);
    assert.equal(output.grade, 'F');
    assert.equal(output.score, F_SCORE_CAP);
  });

  it('quase vencendo (5 dias) de verdade: fraco', async () => {
    const ca = localCa();
    const server = await startTlsServer(realLeaf({ signedBy: signedByCa, endsIn: 5 * DAY + 12 * 3_600_000 }));
    const { byId } = await runReal(server, { ca: ca.pem });
    assert.equal(byId('validity').status, 'weak');
  });

  it('chave ECDSA P-256 real', async () => {
    const ca = localCa();
    const ec = await startTlsServer(realLeaf({ signedBy: signedByCa, key: 'ec256' }));
    const result = await runReal(ec, { ca: ca.pem });
    assert.equal(result.byId('key').status, 'ok');
    assert.equal(result.byId('signature').evidence, 'ECDSA com SHA-256'); // assinado pela CA de teste (ECDSA P-256)
  });

  it('OCSP stapling: informa quando o servidor entrega a resposta', async () => {
    const ca = localCa();
    const stapled = await startTlsServer(realLeaf({ signedBy: signedByCa }), {}, (callback) => callback(null, Buffer.from('resposta-ocsp-de-teste')));
    const withStaple = await runReal(stapled, { ca: ca.pem });
    assert.ok(withStaple.byId('ocsp').evidence.includes('entrega a resposta OCSP'), withStaple.byId('ocsp').evidence);
    const plain = await startTlsServer(realLeaf({ signedBy: signedByCa }));
    const without = await runReal(plain, { ca: ca.pem });
    assert.ok(without.byId('ocsp').evidence.includes('não entregou'));
  });

  it('porta fechada: target_unreachable, sem nota', async () => {
    const closed = await new Promise<number>((resolve) => {
      const probeServer = net.createServer();
      probeServer.listen(0, '127.0.0.1', () => {
        const { port } = probeServer.address() as net.AddressInfo;
        probeServer.close(() => resolve(port));
      });
    });
    const fakeServer: LocalServer = { port: closed, sni: [], close: async () => {} };
    await assert.rejects(runReal(fakeServer), (error: unknown) => error instanceof ToolError && error.code === 'target_unreachable');
  });
});

describe('cert: timeout e abort reais (servidor que aceita a conexão e nunca responde)', { timeout: 30_000 }, () => {
  async function startSilentServer() {
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      openSockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => {});
      socket.resume(); // sem ler, o servidor nem perceberia o fim da conexão feito pelo cliente
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    netServers.push(server);
    return { port: (server.address() as net.AddressInfo).port, sockets };
  }

  it('timeout da sonda (80 ms): target_timeout rápido e o socket é fechado do lado do cliente', async () => {
    const silent = await startSilentServer();
    const started = Date.now();
    await assert.rejects(
      runReal({ port: silent.port, sni: [], close: async () => {} }, { timeoutMs: 80 }),
      (error: unknown) => error instanceof ToolError && error.code === 'target_timeout',
    );
    assert.ok(Date.now() - started < 2000);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(silent.sockets.size, 0, 'nenhum socket ficou aberto');
  });

  it('abort durante o handshake: para na hora e fecha o socket', async () => {
    const silent = await startSilentServer();
    const controller = new AbortController();
    const started = Date.now();
    const pending = runReal({ port: silent.port, sni: [], close: async () => {} }, { timeoutMs: 20_000, controller });
    pending.catch(() => {});
    setTimeout(() => controller.abort(), 60);
    await assert.rejects(pending, (error: unknown) => error instanceof ToolError && error.code === 'target_timeout');
    assert.ok(Date.now() - started < 3000, 'não esperou o prazo de 20 s');
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(silent.sockets.size, 0, 'nenhum socket ficou aberto');
  });
});

describe('tls: sonda real isolada', { timeout: 30_000 }, () => {
  it('sinal já abortado: rejeita sem abrir conexão', async () => {
    const controller = new AbortController();
    controller.abort();
    const probe = createTlsProbe({ port: 9 });
    await assert.rejects(
      probe({ hostname: D, ip: '127.0.0.1', family: 4, verify: true, timeoutMs: 1000, signal: controller.signal }),
      (error: unknown) => error instanceof TlsProbeError && error.code === 'ABORT_ERR',
    );
  });

  it('erros de verificação trazem o código do OpenSSL (para classificar a falha)', async () => {
    const server = await startTlsServer(realLeaf());
    const probe = createTlsProbe({ port: server.port });
    await assert.rejects(
      probe({ hostname: D, ip: '127.0.0.1', family: 4, verify: true, timeoutMs: 3000, signal: new AbortController().signal }),
      (error: unknown) => error instanceof TlsProbeError && error.code === 'DEPTH_ZERO_SELF_SIGNED_CERT',
    );
  });

  const legacyProbe = (server: LocalServer, extra: { legacyCiphers: boolean }) =>
    createTlsProbe({ port: server.port })({
      hostname: D,
      ip: '127.0.0.1',
      family: 4,
      verify: false,
      minVersion: 'TLSv1',
      maxVersion: 'TLSv1',
      ...extra,
      timeoutMs: 3000,
      signal: new AbortController().signal,
    });

  it('servidor só com TLS 1.2: a recusa de TLS 1.0 chega como ALERTA DO PEER (código e mensagem) e vira "refused"', async () => {
    const server = await startTlsServer(realLeaf(), { maxVersion: 'TLSv1.2' });
    const error = await legacyProbe(server, { legacyCiphers: true }).then(
      () => assert.fail('deveria ter sido recusado'),
      (caught: unknown) => caught,
    );
    assert.ok(error instanceof TlsProbeError);
    assert.equal(error.code, 'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION');
    assert.match(error.message, /alert protocol version/i);
    assert.equal(classifyLegacyProbe('TLSv1', { error }), 'refused');
  });

  it('OpenSSL LOCAL sem suporte a TLS 1.0 (cifras padrão): erro local, NÃO é recusa do servidor → "untestable"', async () => {
    const server = await startTlsServer(realLeaf(), { minVersion: 'TLSv1', maxVersion: 'TLSv1.3', ciphers: 'ALL:@SECLEVEL=0' });
    const error = await legacyProbe(server, { legacyCiphers: false }).then(
      () => assert.fail('o OpenSSL local não deveria conseguir oferecer TLS 1.0 com as cifras padrão'),
      (caught: unknown) => caught,
    );
    assert.ok(error instanceof TlsProbeError);
    assert.equal(error.code, 'ERR_SSL_NO_PROTOCOLS_AVAILABLE');
    assert.equal(classifyLegacyProbe('TLSv1', { error }), 'untestable');
  });

  it('servidor com TLS 1.0 mas SEM cifra em comum: falha de handshake real, que não prova recusa de versão → "untestable"', async () => {
    const server = await startTlsServer(realLeaf(), {
      minVersion: 'TLSv1',
      maxVersion: 'TLSv1.1',
      ciphers: 'ECDHE-RSA-AES128-GCM-SHA256:@SECLEVEL=0', // cifra que só existe a partir do TLS 1.2
    });
    const outcome = await legacyProbe(server, { legacyCiphers: true }).then(
      (result) => ({ result }),
      (error: unknown) => ({ error: error as TlsProbeError }),
    );
    assert.notEqual(classifyLegacyProbe('TLSv1', outcome), 'refused', JSON.stringify('error' in outcome ? outcome.error.code : outcome.result.protocol));
    assert.equal(classifyLegacyProbe('TLSv1', outcome), 'untestable');
  });

  it('pelo runner: servidor TLS 1.0 sem cifra em comum deixa o item não verificado (nunca ok)', async () => {
    const ca = localCa();
    const server = await startTlsServer(realLeaf({ signedBy: signedByCa }), {
      minVersion: 'TLSv1',
      maxVersion: 'TLSv1.3',
      ciphers: 'ECDHE-RSA-AES128-GCM-SHA256:@SECLEVEL=0',
    });
    const { byId } = await runReal(server, { ca: ca.pem });
    assert.notEqual(byId('legacy').status, 'ok');
  });

  it('verify:false lê o certificado apresentado, sem confiar nele (authorized false)', async () => {
    const server = await startTlsServer(realLeaf());
    const probe = createTlsProbe({ port: server.port });
    const result = await probe({ hostname: D, ip: '127.0.0.1', family: 4, verify: false, timeoutMs: 3000, signal: new AbortController().signal });
    assert.equal(result.authorized, false);
    assert.ok(result.certificate && result.certificate.length > 100);
    assert.equal(result.protocol, 'TLSv1.3');
  });
});

describe('cert: fluxo ao vivo (onCheck)', () => {
  it('a cadeia sai primeiro; todos os itens saem uma vez e batem com o resultado final', async () => {
    const seen: ToolCheck[] = [];
    const { output } = await run({ onCheck: (check) => seen.push(check) });
    assert.equal(seen[0].id, 'chain');
    assert.deepEqual([...seen.map((check) => check.id)].sort(), output.checks.map((check) => check.id).sort());
    assert.equal(new Set(seen.map((check) => check.id)).size, seen.length);
    for (const check of seen) assert.equal(check.status, output.checks.find((item) => item.id === check.id)?.status);
  });

  it('o item de redirecionamento sai assim que termina, sem esperar as sondas de TLS antigo', async () => {
    const seen: string[] = [];
    let releaseLegacy: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseLegacy = resolve;
    });
    const base = fakeProbe({});
    const probe: TlsProbe = async (options) => {
      if (options.legacyCiphers) await gate;
      return base.probe(options);
    };
    const pending = run({ probe, onCheck: (check) => seen.push(check.id) });
    for (let i = 0; i < 50 && !seen.includes('http_redirect'); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(seen.includes('chain'));
    assert.ok(seen.includes('http_redirect'), 'redirecionamento anunciado antes das sondas legadas');
    assert.ok(!seen.includes('legacy'), 'sondas legadas ainda pendentes');
    releaseLegacy();
    await pending;
    assert.ok(seen.includes('legacy'));
  });

  it('se o handshake falha, nada é anunciado', async () => {
    const seen: ToolCheck[] = [];
    await assert.rejects(
      run({
        onCheck: (check) => seen.push(check),
        probe: async () => {
          throw new TlsProbeError('ECONNREFUSED', 'recusado');
        },
      }),
    );
    assert.deepEqual(seen, []);
  });
});
