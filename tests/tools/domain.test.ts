import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createDomainRunner, DKIM_SELECTORS, type DomainRunnerOptions } from '../../server-lib/tools/domain.js';
import type { ToolContext } from '../../server-lib/tools/pipeline.js';
import { ToolError, type ToolCheck } from '../../server-lib/tools/types.js';
import { a, aaaa, goodZone, key, makeFakeDoh, mx, T, txt, type Mode, type Provider, type Zone } from './dns-fake.js';
import { errorOf, makeDeps, post, resultOf } from './helpers.js';

const D = 'exemplo.com.br';

interface RunOptions {
  behavior?: (provider: Provider, name: string, type: string) => Mode;
  runner?: DomainRunnerOptions;
  target?: string;
  domain?: string;
  controller?: AbortController;
  onCheck?: ToolContext['onCheck'];
}

async function run(zone: Zone, options: RunOptions = {}) {
  const fake = makeFakeDoh(zone, options.behavior);
  const runner = createDomainRunner({ fetchFn: fake.fetchFn, checkTimeoutMs: 300, primaryShare: 0.5, ...options.runner });
  const controller = options.controller ?? new AbortController();
  const context: ToolContext = {
    tool: 'domain',
    target: options.target ?? D,
    registrableDomain: options.domain ?? D,
    addresses: [],
    fetch: async () => {
      throw new Error('a ferramenta domain não pode conectar ao alvo');
    },
    signal: controller.signal,
    now: () => new Date(0),
    ...(options.onCheck ? { onCheck: options.onCheck } : {}),
  };
  const output = await runner(context);
  const byId = (id: string): ToolCheck => {
    const found = output.checks.find((check) => check.id === id);
    assert.ok(found, `verificação ${id} presente`);
    return found;
  };
  return { output, calls: fake.calls, byId };
}

const withTxt = (domain: string, ...records: ReturnType<typeof txt>[]): Zone => ({
  ...goodZone(domain),
  [key(domain, 'TXT')]: { answers: records },
});

describe('domain: domínio perfeito', () => {
  it('todas as verificações OK = 100 (A), CTA neutra, nada fora da nota além do informativo', async () => {
    const { output, byId } = await run(goodZone(D));
    assert.equal(output.score, 100);
    assert.equal(output.grade, 'A');
    assert.deepEqual(output.notVerified, []);
    assert.deepEqual(
      output.checks.map((check) => check.id),
      ['exists', 'mx', 'spf', 'dmarc', 'dkim', 'dnssec', 'caa', 'mtasts'],
    );
    for (const id of ['exists', 'mx', 'spf', 'dmarc', 'dkim', 'dnssec', 'caa']) assert.equal(byId(id).status, 'ok', id);
    assert.equal(byId('mtasts').status, 'info');
    assert.deepEqual(output.cta, { label: 'Falar com especialista', href: '/contato' });
  });

  it('a evidência traz o valor real encontrado', async () => {
    const { byId } = await run(goodZone(D));
    assert.equal(byId('spf').evidence, 'v=spf1 include:_spf.exemplo-provedor.test -all');
    assert.equal(byId('dmarc').evidence, `v=DMARC1; p=reject; rua=mailto:dmarc@${D}`);
    assert.equal(byId('mx').evidence, '10 mail.exemplo-provedor.test.');
    assert.ok(byId('exists').evidence.includes('93.184.216.34'));
    assert.ok(byId('exists').evidence.includes('2606:4700:4700::1111'));
    assert.ok(byId('dnssec').evidence.includes('12345 13 2 ABCDEF0123456789'));
    assert.ok(byId('dnssec').evidence.includes('(AD): sim'));
    assert.ok(byId('caa').evidence.includes('issue "autoridade.example"'));
    assert.ok(byId('dkim').evidence.includes('google'));
  });

  it('só faz perguntas DNS pelos endpoints DoH fixos e nunca conecta ao alvo', async () => {
    const { calls } = await run(goodZone(D));
    assert.ok(calls.length >= 14);
    assert.ok(calls.every((call) => call.provider === 'cloudflare'), 'sem falha, a reserva não é usada');
    const names = new Set(calls.map((call) => `${call.type} ${call.name}`));
    assert.ok(names.has(`A ${D}`) && names.has(`AAAA ${D}`) && names.has(`MX ${D}`) && names.has(`TXT ${D}`));
    assert.ok(names.has(`TXT _dmarc.${D}`) && names.has(`DS ${D}`) && names.has(`CAA ${D}`) && names.has(`TXT _mta-sts.${D}`));
    for (const selector of DKIM_SELECTORS) assert.ok(names.has(`TXT ${selector}._domainkey.${D}`), selector);
    assert.equal(calls.filter((call) => call.type === 'DS').every((call) => call.dnssec), true);
  });
});

describe('domain: existência (A/AAAA)', () => {
  it('NXDOMAIN encerra o teste com domain_not_found, sem nota', async () => {
    const zone: Zone = { [key(D, 'A')]: { rcode: 3 }, [key(D, 'AAAA')]: { rcode: 3 } };
    await assert.rejects(run(zone), (error: unknown) => error instanceof ToolError && error.code === 'domain_not_found');
  });

  it('NXDOMAIN em só uma das consultas já basta', async () => {
    const zone: Zone = { [key(D, 'A')]: { answers: [a('93.184.216.34')] }, [key(D, 'AAAA')]: { rcode: 3 } };
    await assert.rejects(run(zone), (error: unknown) => error instanceof ToolError && error.code === 'domain_not_found');
  });

  for (const [name, record] of [
    ['A 10.0.0.1', a('10.0.0.1')],
    ['A 127.0.0.1', a('127.0.0.1')],
    ['A 169.254.169.254', a('169.254.169.254')],
    ['A 100.64.0.1 (CGNAT)', a('100.64.0.1')],
    ['AAAA fd00::1', aaaa('fd00::1')],
    ['AAAA ::1', aaaa('::1')],
  ] as const) {
    it(`domínio que aponta para ${name}: private_target`, async () => {
      const zone = { ...goodZone(D), [key(D, record.type === T.A ? 'A' : 'AAAA')]: { answers: [record] } };
      await assert.rejects(run(zone), (error: unknown) => error instanceof ToolError && error.code === 'private_target');
    });
  }

  it('um IP público misturado a um privado também é recusado', async () => {
    const zone = { ...goodZone(D), [key(D, 'A')]: { answers: [a('93.184.216.34'), a('192.168.0.5')] } };
    await assert.rejects(run(zone), (error: unknown) => error instanceof ToolError && error.code === 'private_target');
  });

  it('domínio sem A/AAAA mas com MX existe (NODATA não é NXDOMAIN)', async () => {
    const zone = { ...goodZone(D), [key(D, 'A')]: {}, [key(D, 'AAAA')]: {} };
    const { byId, output } = await run(zone);
    assert.equal(byId('exists').status, 'ok');
    assert.ok(byId('exists').evidence.includes('Sem registros A/AAAA'));
    assert.equal(output.score, 100);
  });

  it('CNAME na resposta não conta como endereço', async () => {
    const zone = {
      ...goodZone(D),
      [key(D, 'A')]: { answers: [{ type: T.CNAME, data: 'outro.exemplo.test.' }, a('93.184.216.34')] },
    };
    const { byId } = await run(zone);
    assert.equal(byId('exists').evidence, 'A/AAAA: 93.184.216.34, 2606:4700:4700::1111');
  });

  it('uma das consultas (AAAA) falha, a outra responde: segue como ok', async () => {
    const { byId } = await run(goodZone(D), { behavior: (_p, _n, type) => (type === 'AAAA' ? 'http500' : 'ok') });
    assert.equal(byId('exists').status, 'ok');
    assert.equal(byId('exists').evidence, 'A/AAAA: 93.184.216.34');
  });

  it('A e AAAA sem resposta nos dois provedores: existência "não verificada", e o resto continua', async () => {
    const { byId, output } = await run(goodZone(D), {
      behavior: (_p, _n, type) => (type === 'A' || type === 'AAAA' ? 'http500' : 'ok'),
    });
    assert.equal(byId('exists').status, 'not_verified');
    assert.ok(output.notVerified.includes('exists'));
    assert.equal(byId('spf').status, 'ok');
    assert.equal(output.score, 100);
  });
});

describe('domain: MX', () => {
  it('lista os servidores por preferência', async () => {
    const zone = { ...goodZone(D), [key(D, 'MX')]: { answers: [mx(20, 'b.mail.test.'), mx(10, 'a.mail.test.')] } };
    const { byId } = await run(zone);
    assert.equal(byId('mx').evidence, '10 a.mail.test.; 20 b.mail.test.');
    assert.equal(byId('mx').status, 'ok');
  });

  it('MX nulo (0 .) declara que não recebe e-mail: ok', async () => {
    const zone = { ...goodZone(D), [key(D, 'MX')]: { answers: [mx(0, '.')] } };
    const { byId } = await run(zone);
    assert.equal(byId('mx').status, 'ok');
    assert.ok(byId('mx').explanation.includes('não recebe e-mail'));
  });

  it('sem MX: aviso (parcial), "este domínio não recebe e-mail", e ajusta os textos de SPF/DMARC que falham', async () => {
    const zone: Zone = {
      ...goodZone(D),
      [key(D, 'MX')]: {},
      [key(D, 'TXT')]: { answers: [] },
      [key(`_dmarc.${D}`, 'TXT')]: { answers: [] },
    };
    const { byId } = await run(zone);
    assert.equal(byId('mx').status, 'partial');
    assert.ok(byId('mx').explanation.includes('não recebe e-mail'));
    assert.equal(byId('spf').status, 'fail');
    assert.ok(byId('spf').explanation.includes('Mesmo sem receber e-mail'));
    assert.ok(byId('dmarc').explanation.includes('Mesmo sem receber e-mail'));
  });

  it('com MX, o texto de ajuste não aparece', async () => {
    const zone: Zone = { ...goodZone(D), [key(D, 'TXT')]: { answers: [] } };
    const { byId } = await run(zone);
    assert.equal(byId('spf').status, 'fail');
    assert.equal(byId('spf').explanation.includes('Mesmo sem receber e-mail'), false);
  });
});

describe('domain: SPF', () => {
  const cases: Array<[string, string[], string, string]> = [
    ['-all', ['v=spf1 include:a.test -all'], 'ok', 'recusa'],
    ['~all', ['v=spf1 include:a.test ~all'], 'partial', '~all'],
    ['?all', ['v=spf1 include:a.test ?all'], 'fail', 'neutro'],
    ['+all', ['v=spf1 +all'], 'fail', '+all'],
    ['all sem sinal', ['v=spf1 mx all'], 'fail', '+all'],
    ['sem all', ['v=spf1 include:a.test'], 'fail', 'regra final'],
    ['maiúsculas', ['V=SPF1 MX -ALL'], 'ok', 'recusa'],
  ];
  for (const [name, records, status, text] of cases) {
    it(`${name} → ${status}`, async () => {
      const { byId } = await run(withTxt(D, ...records.map((record) => txt(record))));
      assert.equal(byId('spf').status, status);
      assert.ok(byId('spf').explanation.includes(text), byId('spf').explanation);
      assert.equal(byId('spf').evidence, records[0]);
    });
  }

  it('ausente (só outros TXT) → falha', async () => {
    const { byId } = await run(withTxt(D, txt('google-site-verification=abc')));
    assert.equal(byId('spf').status, 'fail');
    assert.ok(byId('spf').evidence.includes('Nenhum registro SPF'));
  });

  it('mais de um registro SPF → falha, mostrando os dois', async () => {
    const { byId } = await run(withTxt(D, txt('v=spf1 -all'), txt('v=spf1 include:a.test ~all')));
    assert.equal(byId('spf').status, 'fail');
    assert.ok(byId('spf').explanation.includes('2 registros SPF'));
    assert.ok(byId('spf').evidence.includes('v=spf1 -all | v=spf1 include:a.test ~all'));
  });

  it('redirect= sem all: não seguimos, então "não verificado"', async () => {
    const { byId, output } = await run(withTxt(D, txt('v=spf1 redirect=_spf.outro.test')));
    assert.equal(byId('spf').status, 'not_verified');
    assert.ok(output.notVerified.includes('spf'));
  });

  it('registro dividido em várias strings é remontado', async () => {
    const { byId } = await run(withTxt(D, txt('v=spf1 include:a.test ', '-all')));
    assert.equal(byId('spf').status, 'ok');
    assert.equal(byId('spf').evidence, 'v=spf1 include:a.test -all');
  });

  it('"all" dentro de outro mecanismo não é confundido com a regra final', async () => {
    const { byId } = await run(withTxt(D, txt('v=spf1 include:all.exemplo.test')));
    assert.equal(byId('spf').status, 'fail');
  });
});

describe('domain: DMARC', () => {
  const dmarcZone = (record: string | null, ...extra: string[]): Zone => ({
    ...goodZone(D),
    [key(`_dmarc.${D}`, 'TXT')]: { answers: record === null ? [] : [txt(record), ...extra.map((value) => txt(value))] },
  });

  it('p=reject com rua → ok, sem aviso', async () => {
    const { byId } = await run(dmarcZone('v=DMARC1; p=reject; rua=mailto:r@exemplo.com.br'));
    assert.equal(byId('dmarc').status, 'ok');
    assert.equal(byId('dmarc').explanation.includes('Aviso'), false);
  });

  it('p=reject sem rua → continua ok, mas avisa', async () => {
    const { byId } = await run(dmarcZone('v=DMARC1; p=reject'));
    assert.equal(byId('dmarc').status, 'ok');
    assert.ok(byId('dmarc').explanation.includes("não há endereço 'rua'"));
    assert.ok(byId('dmarc').fix?.includes('rua='));
  });

  it('p=quarantine → parcial', async () => {
    const { byId } = await run(dmarcZone('v=DMARC1; p=quarantine; rua=mailto:r@x.test'));
    assert.equal(byId('dmarc').status, 'partial');
    assert.ok(byId('dmarc').fix?.includes('p=reject'));
  });

  it("p=none → fraco, com o texto da especificação", async () => {
    const { byId } = await run(dmarcZone('v=DMARC1; p=none; rua=mailto:r@x.test'));
    assert.equal(byId('dmarc').status, 'weak');
    assert.ok(byId('dmarc').explanation.includes("DMARC em modo 'none'"));
    assert.ok(byId('dmarc').fix?.includes('quarantine'));
  });

  it('ausente → falha (inclusive NXDOMAIN em _dmarc)', async () => {
    assert.equal((await run(dmarcZone(null))).byId('dmarc').status, 'fail');
    const nx: Zone = { ...goodZone(D), [key(`_dmarc.${D}`, 'TXT')]: { rcode: 3 } };
    const { byId } = await run(nx);
    assert.equal(byId('dmarc').status, 'fail');
    assert.ok(byId('dmarc').evidence.includes('Nenhum registro DMARC'));
  });

  it('sem p= válido → falha', async () => {
    assert.equal((await run(dmarcZone('v=DMARC1; rua=mailto:r@x.test'))).byId('dmarc').status, 'fail');
    assert.equal((await run(dmarcZone('v=DMARC1; p=banana'))).byId('dmarc').status, 'fail');
  });

  it('mais de um registro DMARC → falha', async () => {
    const { byId } = await run(dmarcZone('v=DMARC1; p=reject', 'v=DMARC1; p=none'));
    assert.equal(byId('dmarc').status, 'fail');
    assert.ok(byId('dmarc').explanation.includes('2 registros DMARC'));
  });

  it('pct menor que 100 gera aviso, sem mudar o estado', async () => {
    const { byId } = await run(dmarcZone('v=DMARC1; p=reject; pct=25; rua=mailto:r@x.test'));
    assert.equal(byId('dmarc').status, 'ok');
    assert.ok(byId('dmarc').explanation.includes('pct=25'));
  });

  it('TXT que só parece DMARC é ignorado', async () => {
    const { byId } = await run(dmarcZone('p=reject; rua=mailto:r@x.test'));
    assert.equal(byId('dmarc').status, 'fail');
  });
});

describe('domain: DKIM', () => {
  it('encontrado em qualquer seletor comum → ok, listando quais', async () => {
    const zone: Zone = {
      ...goodZone(D),
      [key(`google._domainkey.${D}`, 'TXT')]: { answers: [] },
      [key(`selector1._domainkey.${D}`, 'TXT')]: { answers: [txt('v=DKIM1; k=rsa; p=ABCDEF')] },
      [key(`k1._domainkey.${D}`, 'TXT')]: { answers: [txt('k=rsa; p=GHIJKL')] },
    };
    const { byId } = await run(zone);
    assert.equal(byId('dkim').status, 'ok');
    assert.equal(byId('dkim').evidence, 'Chave DKIM encontrada no(s) seletor(es): selector1, k1.');
  });

  it('não encontrado → "não verificado" (fora da nota), nunca falha', async () => {
    const zone: Zone = { ...goodZone(D), [key(`google._domainkey.${D}`, 'TXT')]: { rcode: 3 } };
    const { byId, output } = await run(zone);
    assert.equal(byId('dkim').status, 'not_verified');
    assert.ok(output.notVerified.includes('dkim'));
    assert.ok(byId('dkim').evidence.includes(DKIM_SELECTORS.join(', ')));
    assert.equal(output.score, 100, 'DKIM fora da nota não derruba nada');
  });

  it('chave revogada (p= vazio) não conta', async () => {
    const zone: Zone = { ...goodZone(D), [key(`google._domainkey.${D}`, 'TXT')]: { answers: [txt('v=DKIM1; p=')] } };
    assert.equal((await run(zone)).byId('dkim').status, 'not_verified');
  });

  it('seletor que falha em um provedor ainda acha a chave pela reserva', async () => {
    const { byId } = await run(goodZone(D), { behavior: (provider) => (provider === 'cloudflare' ? 'http500' : 'ok') });
    assert.equal(byId('dkim').status, 'ok');
  });

  it('todas as consultas de DKIM sem resposta: não verificado, citando as falhas', async () => {
    const { byId } = await run(goodZone(D), {
      behavior: (_p, name) => (name.includes('_domainkey') ? 'http500' : 'ok'),
    });
    assert.equal(byId('dkim').status, 'not_verified');
    assert.ok(byId('dkim').evidence.includes(`${DKIM_SELECTORS.length} consulta(s) sem resposta`));
  });
});

describe('domain: DNSSEC', () => {
  it('DS no pai + flag AD → ok', async () => {
    assert.equal((await run(goodZone(D))).byId('dnssec').status, 'ok');
  });

  it('sem DS → falha', async () => {
    const zone: Zone = { ...goodZone(D), [key(D, 'DS')]: {} };
    const { byId } = await run(zone);
    assert.equal(byId('dnssec').status, 'fail');
    assert.equal(byId('dnssec').evidence, 'Nenhum registro DS no domínio pai.');
  });

  it('DS presente, mas sem AD (validação não confirmada) → não verificado, não ok', async () => {
    const zone: Zone = { ...goodZone(D), [key(D, 'DS')]: { ad: false, answers: [{ type: T.DS, data: '1 13 2 AB' }] } };
    const { byId, output } = await run(zone);
    assert.equal(byId('dnssec').status, 'not_verified');
    assert.ok(output.notVerified.includes('dnssec'));
    assert.ok(byId('dnssec').evidence.includes('(AD): não'));
  });

  it('SERVFAIL nos dois provedores (ex.: cadeia inválida) → não verificado', async () => {
    const { byId } = await run(goodZone(D), { behavior: (_p, _n, type) => (type === 'DS' ? 'servfail' : 'ok') });
    assert.equal(byId('dnssec').status, 'not_verified');
  });
});

describe('domain: CAA e MTA-STS', () => {
  it('CAA presente → ok; ausente → aviso leve (parcial)', async () => {
    assert.equal((await run(goodZone(D))).byId('caa').status, 'ok');
    const { byId } = await run({ ...goodZone(D), [key(D, 'CAA')]: {} });
    assert.equal(byId('caa').status, 'partial');
    assert.ok(byId('caa').explanation.includes('aviso leve'));
  });

  it('CAA em formato genérico (\\# len hex) é decodificado', async () => {
    const bytes = Buffer.from([0, 5, ...Buffer.from('issue'), ...Buffer.from('letsencrypt.org')]);
    const zone: Zone = {
      ...goodZone(D),
      [key(D, 'CAA')]: { answers: [{ type: T.CAA, data: `\\# ${bytes.length} ${bytes.toString('hex')}` }] },
    };
    assert.equal((await run(zone)).byId('caa').evidence, '0 issue "letsencrypt.org"');
  });

  it('MTA-STS é informativo nos dois casos e nunca entra na nota', async () => {
    const present = await run(goodZone(D));
    assert.equal(present.byId('mtasts').status, 'info');
    assert.ok(present.byId('mtasts').evidence.includes('v=STSv1'));
    const absent = await run({ ...goodZone(D), [key(`_mta-sts.${D}`, 'TXT')]: { rcode: 3 } });
    assert.equal(absent.byId('mtasts').status, 'info');
    assert.equal(absent.byId('mtasts').weight, 0);
    assert.equal(absent.output.score, 100);
  });
});

describe('domain: pontuação a partir da evidência', () => {
  it('domínio fraco: SPF ~all, DMARC none, sem DNSSEC, sem CAA, DKIM não verificado → 33 (F)', async () => {
    const zone: Zone = {
      ...goodZone(D),
      [key(D, 'TXT')]: { answers: [txt('v=spf1 include:a.test ~all')] },
      [key(`_dmarc.${D}`, 'TXT')]: { answers: [txt('v=DMARC1; p=none; rua=mailto:r@x.test')] },
      [key(`google._domainkey.${D}`, 'TXT')]: { rcode: 3 },
      [key(D, 'DS')]: {},
      [key(D, 'CAA')]: {},
    };
    const { output } = await run(zone);
    assert.equal(output.score, 33);
    assert.equal(output.grade, 'F');
    assert.deepEqual(output.notVerified, ['dkim']);
    assert.deepEqual(output.cta, { label: 'Corrigir estes alertas com um especialista', href: '/contato' });
  });

  it('nota abaixo de 75 usa a CTA de correção; 75 ou mais, a CTA simples', async () => {
    // SPF ~all (12,5/25) + DMARC quarantine (15/30), resto ok: (5+12,5+15+15+15+5)/(95) = 67,5/95 → 71 (C)
    const zone: Zone = {
      ...goodZone(D),
      [key(D, 'TXT')]: { answers: [txt('v=spf1 ~all')] },
      [key(`_dmarc.${D}`, 'TXT')]: { answers: [txt('v=DMARC1; p=quarantine; rua=mailto:r@x.test')] },
    };
    const { output } = await run(zone);
    assert.equal(output.score, 71);
    assert.equal(output.grade, 'C');
    assert.equal(output.cta?.label, 'Corrigir estes alertas com um especialista');
  });

  it('o resultado muda com a evidência: não há valor fixo', async () => {
    const better = await run(goodZone(D));
    const worse = await run({ ...goodZone(D), [key(D, 'TXT')]: { answers: [] } });
    assert.ok((worse.output.score as number) < (better.output.score as number));
  });
});

describe('domain: erros parciais e fallback', () => {
  it('uma verificação sem resposta vira "não verificado" e as demais seguem', async () => {
    const { byId, output } = await run(goodZone(D), {
      behavior: (_p, name) => (name.startsWith('_dmarc.') ? 'http500' : 'ok'),
    });
    assert.equal(byId('dmarc').status, 'not_verified');
    assert.ok(byId('dmarc').evidence.includes('Sem resposta'));
    assert.deepEqual(output.notVerified, ['dmarc']);
    for (const id of ['mx', 'spf', 'dkim', 'dnssec', 'caa']) assert.equal(byId(id).status, 'ok', id);
    assert.equal(output.score, 100, 'nota proporcional só ao que foi verificado');
  });

  it('Cloudflare fora do ar: tudo é respondido pelo Google (8.8.8.8)', async () => {
    const { output, calls } = await run(goodZone(D), { behavior: (provider) => (provider === 'cloudflare' ? 'network' : 'ok') });
    assert.equal(output.score, 100);
    assert.ok(calls.some((call) => call.provider === 'google'));
    assert.ok(calls.filter((call) => call.provider === 'google').length >= 14);
  });

  it('Cloudflare só falha em um tipo: só aquela consulta usa a reserva', async () => {
    const { output, calls } = await run(goodZone(D), {
      behavior: (provider, _n, type) => (provider === 'cloudflare' && type === 'CAA' ? 'servfail' : 'ok'),
    });
    assert.equal(output.score, 100);
    assert.deepEqual(calls.filter((call) => call.provider === 'google').map((call) => call.type), ['CAA']);
  });

  it('nada responde: tudo "não verificado" e SEM nota (nunca zero inventado)', async () => {
    const { output } = await run(goodZone(D), { behavior: () => 'http500' });
    assert.equal(output.score, null);
    assert.equal(output.grade, null);
    assert.equal(output.cta, undefined);
    assert.ok(output.checks.every((check) => check.status === 'not_verified'));
    assert.deepEqual(
      output.notVerified.sort(),
      ['caa', 'dkim', 'dmarc', 'dnssec', 'exists', 'mtasts', 'mx', 'spf'].sort(),
    );
  });

  it('verificação que estoura o tempo (5 s no real, 150 ms aqui) vira não verificada, sem derrubar as outras', async () => {
    const started = Date.now();
    const { byId, output } = await run(goodZone(D), {
      runner: { checkTimeoutMs: 150 },
      behavior: (_p, name, type) => (type === 'TXT' && name === D ? 'hang' : 'ok'),
    });
    assert.equal(byId('spf').status, 'not_verified');
    assert.equal(byId('dmarc').status, 'ok');
    assert.equal(output.score, 100);
    assert.ok(Date.now() - started < 3000);
  });
});

describe('domain: subdomínio digitado', () => {
  it('analisa o domínio principal e avisa com uma verificação informativa', async () => {
    const { output, byId, calls } = await run(goodZone(D), { target: `www.${D}`, domain: D });
    assert.equal(output.checks[0].id, 'scope');
    assert.equal(output.checks[0].status, 'info');
    assert.equal(output.checks[0].evidence, D);
    assert.ok(byId('scope').explanation.includes(`www.${D}`));
    assert.ok(calls.every((call) => !call.name.startsWith('www.')));
    assert.equal(output.score, 100);
  });

  it('sem subdomínio, não há verificação de escopo', async () => {
    const { output } = await run(goodZone(D));
    assert.equal(output.checks.some((check) => check.id === 'scope'), false);
  });
});

describe('domain: cancelamento (prazo total)', () => {
  it('sinal já abortado: não faz nenhuma consulta', async () => {
    const controller = new AbortController();
    controller.abort();
    const fake = makeFakeDoh(goodZone(D));
    const runner = createDomainRunner({ fetchFn: fake.fetchFn });
    await assert.rejects(
      runner({ tool: 'domain', target: D, registrableDomain: D, addresses: [], fetch: async () => { throw new Error('x'); }, signal: controller.signal, now: () => new Date(0) }),
      (error: unknown) => error instanceof ToolError && error.code === 'target_timeout',
    );
    assert.equal(fake.calls.length, 0);
  });

  it('abortado enquanto a existência está pendente: para, sem consultas novas nem reserva', async () => {
    const controller = new AbortController();
    const pending = run(goodZone(D), { behavior: () => 'hang', runner: { checkTimeoutMs: 5000 }, controller });
    setTimeout(() => controller.abort(), 40);
    await assert.rejects(pending, (error: unknown) => error instanceof ToolError && error.code === 'target_timeout');
  });

  it('abortado no meio das demais verificações: rejeita e nenhuma consulta da reserva é feita depois', async () => {
    const controller = new AbortController();
    const fake = makeFakeDoh(goodZone(D), (_p, _n, type) => (type === 'A' || type === 'AAAA' ? 'ok' : 'hang'));
    const runner = createDomainRunner({ fetchFn: fake.fetchFn, checkTimeoutMs: 5000 });
    const pending = runner({
      tool: 'domain',
      target: D,
      registrableDomain: D,
      addresses: [],
      fetch: async () => { throw new Error('x'); },
      signal: controller.signal,
      now: () => new Date(0),
    });
    pending.catch(() => {});
    setTimeout(() => controller.abort(), 60);
    await assert.rejects(pending, (error: unknown) => error instanceof ToolError && error.code === 'target_timeout');
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(fake.calls.filter((call) => call.provider === 'google').length, 0);
    const total = fake.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(fake.calls.length, total, 'nenhuma consulta nova depois do aborto');
  });
});

describe('domain: integrado ao pipeline', () => {
  const clock = { ms: Date.parse('2026-12-01T12:00:00Z') };
  const setup = (zone: Zone) => {
    const fake = makeFakeDoh(zone);
    const { deps, counters } = makeDeps(clock, {
      runners: { domain: createDomainRunner({ fetchFn: fake.fetchFn, checkTimeoutMs: 300 }) },
      resolve: async () => {
        counters.resolve += 1;
        throw Object.assign(new Error('o pipeline não deveria resolver o alvo'), { code: 'ENOTFOUND' });
      },
    });
    return { deps, counters, fake };
  };

  it('200 com o contrato completo, sem usar o resolvedor do sistema (connectsToTarget: false)', async () => {
    const { deps, counters } = setup(goodZone(D));
    const response = await post(deps, { target: `https://${D}/qualquer` });
    assert.equal(response.status, 200);
    const result = resultOf(response);
    assert.equal(result.tool, 'domain');
    assert.equal(result.target, D);
    assert.equal(result.score, 100);
    assert.equal(result.grade, 'A');
    assert.equal(result.cached, false);
    assert.equal(counters.resolve, 0);
  });

  it('domínio inexistente (NXDOMAIN) → 404 "não encontrado", sem nota', async () => {
    const { deps } = setup({ [key(D, 'A')]: { rcode: 3 }, [key(D, 'AAAA')]: { rcode: 3 } });
    const response = await post(deps, { target: D });
    assert.equal(response.status, 404);
    assert.equal(errorOf(response).code, 'domain_not_found');
    assert.equal('score' in response.body, false);
  });

  it('domínio que aponta para 10.0.0.1 → 422', async () => {
    const { deps } = setup({ [key(D, 'A')]: { answers: [a('10.0.0.1')] } });
    const response = await post(deps, { target: D });
    assert.equal(response.status, 422);
    assert.equal(errorOf(response).code, 'private_target');
  });

  it('segunda consulta vem do cache e não refaz perguntas DNS', async () => {
    const { deps, fake } = setup(goodZone(D));
    await post(deps, { target: D });
    const asked = fake.calls.length;
    const second = await post(deps, { target: D });
    assert.equal(resultOf(second).cached, true);
    assert.equal(fake.calls.length, asked);
  });

  it('nenhum DNS responde: 200 sem nota (score null), não erro', async () => {
    const fake = makeFakeDoh(goodZone(D), () => 'network');
    const { deps } = makeDeps(clock, { runners: { domain: createDomainRunner({ fetchFn: fake.fetchFn, checkTimeoutMs: 100 }) } });
    const response = await post(deps, { target: D });
    assert.equal(response.status, 200);
    assert.equal(resultOf(response).score, null);
    assert.equal(resultOf(response).grade, null);
  });

  it('prazo total do pipeline aborta as consultas DoH em curso (504)', async () => {
    const fake = makeFakeDoh(goodZone(D), () => 'hang');
    const { deps } = makeDeps(clock, {
      totalTimeoutMs: 60,
      runners: { domain: createDomainRunner({ fetchFn: fake.fetchFn, checkTimeoutMs: 5000 }) },
    });
    const response = await post(deps, { target: D });
    assert.equal(response.status, 504);
    assert.equal(errorOf(response).code, 'target_timeout');
  });
});

describe('domain: fluxo ao vivo (onCheck)', () => {
  it('anuncia cada verificação uma vez, com os mesmos ids do resultado final, e "exists" antes das demais', async () => {
    const seen: ToolCheck[] = [];
    const { output } = await run(goodZone(D), { onCheck: (check) => seen.push(check) });
    assert.equal(seen[0].id, 'exists');
    assert.deepEqual([...seen.map((check) => check.id)].sort(), output.checks.map((check) => check.id).sort());
    assert.equal(new Set(seen.map((check) => check.id)).size, seen.length);
    for (const check of seen) {
      const final = output.checks.find((item) => item.id === check.id);
      assert.equal(check.status, final?.status);
      assert.equal(check.evidence, final?.evidence);
    }
  });

  it('o runner funciona igual sem onCheck', async () => {
    const withHook = await run(goodZone(D), { onCheck: () => undefined });
    const without = await run(goodZone(D));
    assert.deepEqual(withHook.output, without.output);
  });
});
