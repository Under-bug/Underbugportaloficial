import {
  createDohClient,
  DNS_TYPE_CODE,
  DohError,
  txtRecords,
  type DohFetch,
  type DohProvider,
  type DohQuery,
  type DohResponse,
} from './doh.js';
import { isPublicIp } from './ip.js';
import type { ToolContext, ToolRunner } from './pipeline.js';
import { scoreChecks } from './scoring.js';
import { ToolError, type ToolCheck, type ToolRunnerOutput } from './types.js';

/**
 * /api/tools/domain: "alguém consegue mandar e-mail falso em nome desta empresa ou desviar o tráfego dela?"
 * Só consultas DNS-over-HTTPS (Cloudflare 1.1.1.1, reserva Google 8.8.8.8). Nunca conecta ao domínio testado.
 * Cada estado e a nota saem da evidência de uma consulta real; sem resposta, a verificação fica "não verificada"
 * e sai do cálculo. Pesos e regras: especificação funcional, Parte 2 — Domínio e e-mail.
 */

export const DKIM_SELECTORS = ['google', 'selector1', 'selector2', 'default', 'k1', 's1', 'mail'] as const;

export const WEIGHTS = { mx: 5, spf: 25, dmarc: 30, dkim: 15, dnssec: 15, caa: 5 } as const;

const LABELS = {
  scope: 'Domínio analisado',
  exists: 'Domínio existe',
  mx: 'Recebe e-mail (MX)',
  spf: 'SPF (quem pode enviar e-mail pelo domínio)',
  dmarc: 'DMARC (bloqueio de e-mail falso)',
  dkim: 'DKIM (assinatura dos e-mails)',
  dnssec: 'DNSSEC (proteção contra desvio de DNS)',
  caa: 'CAA (quem pode emitir certificado)',
  mtasts: 'MTA-STS (e-mail só por conexão segura)',
} as const;

type CheckKey = keyof typeof LABELS;

const MAX_EVIDENCE = 500;
const short = (text: string, max = MAX_EVIDENCE) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

const SCORED_BASE = (id: Exclude<CheckKey, 'scope' | 'exists' | 'mtasts'>) => ({
  id,
  label: LABELS[id],
  weight: WEIGHTS[id],
});
const UNSCORED_BASE = (id: 'exists' | 'mtasts') => ({ id, label: LABELS[id], weight: 0 });

function notVerified(base: { id: string; label: string; weight: number }, why: string): ToolCheck {
  return {
    ...base,
    status: 'not_verified',
    evidence: why,
    explanation: 'Não foi possível verificar este item agora, então ele ficou fora da nota. Tente de novo mais tarde.',
  };
}

const NO_ANSWER = 'Sem resposta dos servidores DNS consultados (Cloudflare e Google).';

/** Executa uma verificação isolada: falha de DNS vira "não verificado" e nunca derruba as demais. */
async function guarded(
  base: { id: string; label: string; weight: number },
  signal: AbortSignal,
  run: () => Promise<ToolCheck>,
): Promise<ToolCheck> {
  try {
    return await run();
  } catch (error) {
    if (signal.aborted) throw new ToolError('target_timeout');
    if (error instanceof DohError) return notVerified(base, NO_ANSWER);
    throw error;
  }
}

// ---------------------------------------------------------------- existência (A/AAAA)

async function checkExists(query: DohQuery, domain: string, signal: AbortSignal): Promise<ToolCheck> {
  const [a, aaaa] = await Promise.allSettled([query(domain, 'A', signal), query(domain, 'AAAA', signal)]);
  if (signal.aborted) throw new ToolError('target_timeout');
  const answered = [a, aaaa].flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));

  // NXDOMAIN encerra o teste: "domínio não encontrado", sem nota.
  if (answered.some((response) => response.rcode === 3)) throw new ToolError('domain_not_found');

  const ips = [
    ...new Set(
      answered.flatMap((response) =>
        response.answers
          .filter((answer) => answer.type === DNS_TYPE_CODE.A || answer.type === DNS_TYPE_CODE.AAAA)
          .map((answer) => answer.data),
      ),
    ),
  ];
  // Um domínio que aponta para rede interna não é testado (mesma regra das outras ferramentas).
  if (ips.some((ip) => !isPublicIp(ip))) throw new ToolError('private_target');

  const base = UNSCORED_BASE('exists');
  if (answered.length === 0) return notVerified(base, NO_ANSWER);
  return {
    ...base,
    status: 'ok',
    evidence: ips.length > 0 ? short(`A/AAAA: ${ips.slice(0, 10).join(', ')}`) : 'Sem registros A/AAAA (o domínio existe no DNS).',
    explanation: 'O domínio existe no DNS e não aponta para endereços internos.',
  };
}

// ---------------------------------------------------------------- MX

type MailState = 'present' | 'null' | 'absent' | 'unknown';

async function checkMx(
  query: DohQuery,
  domain: string,
  signal: AbortSignal,
): Promise<{ check: ToolCheck; mail: MailState }> {
  const base = SCORED_BASE('mx');
  const response = await query(domain, 'MX', signal);
  const records = response.answers
    .filter((answer) => answer.type === DNS_TYPE_CODE.MX)
    .map((answer) => {
      const [preference, ...host] = answer.data.trim().split(/\s+/);
      return { preference: Number(preference), host: host.join(' ') };
    })
    .filter((record) => Number.isFinite(record.preference) && record.host !== '')
    .sort((x, y) => x.preference - y.preference);

  if (records.length === 0) {
    return {
      mail: 'absent',
      check: {
        ...base,
        status: 'partial',
        evidence: 'Nenhum registro MX encontrado.',
        explanation: 'Este domínio não recebe e-mail. Se isso é intencional, tudo bem; se não, ninguém consegue escrever para ele.',
        fix: 'Se o domínio deve receber e-mail, cadastre os registros MX do seu provedor de e-mail.',
      },
    };
  }
  if (records.length === 1 && records[0].host === '.') {
    return {
      mail: 'null',
      check: {
        ...base,
        status: 'ok',
        evidence: short(`${records[0].preference} .`),
        explanation: 'O domínio declara, de forma explícita, que não recebe e-mail (MX nulo).',
      },
    };
  }
  return {
    mail: 'present',
    check: {
      ...base,
      status: 'ok',
      evidence: short(records.slice(0, 5).map((record) => `${record.preference} ${record.host}`).join('; ')),
      explanation: 'O domínio tem servidores de e-mail configurados.',
    },
  };
}

// ---------------------------------------------------------------- SPF

async function checkSpf(query: DohQuery, domain: string, signal: AbortSignal): Promise<ToolCheck> {
  const base = SCORED_BASE('spf');
  const records = txtRecords(await query(domain, 'TXT', signal)).filter((value) => /^v=spf1(\s|$)/i.test(value.trim()));

  if (records.length === 0) {
    return {
      ...base,
      status: 'fail',
      evidence: 'Nenhum registro SPF (v=spf1) encontrado.',
      explanation:
        'Sem SPF, os provedores de e-mail não sabem quais servidores podem enviar mensagens em nome do seu domínio, e e-mails falsos passam com facilidade.',
      fix: 'Publique um registro TXT com v=spf1 listando seus servidores de envio e terminando em -all.',
    };
  }
  if (records.length > 1) {
    return {
      ...base,
      status: 'fail',
      evidence: short(records.map((record) => record.trim()).join(' | ')),
      explanation: `Há ${records.length} registros SPF. O correto é um só: com mais de um, o SPF é inválido e os provedores o ignoram.`,
      fix: 'Una tudo em um único registro SPF e apague os demais.',
    };
  }

  const record = records[0].trim();
  const all = /(?:^|\s)([+\-~?]?)all(?=\s|$)/i.exec(record);
  const evidence = short(record);
  if (!all) {
    if (/(?:^|\s)redirect=\S+/i.test(record)) {
      return {
        ...base,
        status: 'not_verified',
        evidence,
        explanation: 'O SPF usa redirect para outro domínio. Não seguimos esse redirecionamento, então este item ficou fora da nota.',
      };
    }
    return {
      ...base,
      status: 'fail',
      evidence,
      explanation: 'O SPF não termina com uma regra final (all): quem não está na lista não é tratado de forma nenhuma.',
      fix: 'Termine o registro com -all.',
    };
  }
  switch (all[1]) {
    case '-':
      return {
        ...base,
        status: 'ok',
        evidence,
        explanation: 'O SPF recusa e-mails enviados por servidores que não estão na lista autorizada (-all).',
      };
    case '~':
      return {
        ...base,
        status: 'partial',
        evidence,
        explanation: 'O SPF só marca como suspeitos os e-mails de servidores não autorizados (~all); muitos provedores ainda os entregam.',
        fix: 'Depois de conferir que a lista de servidores está completa, troque ~all por -all.',
      };
    case '?':
      return {
        ...base,
        status: 'fail',
        evidence,
        explanation: 'O SPF é neutro (?all): não diz nada sobre servidores não autorizados, então não protege contra e-mail falso.',
        fix: 'Troque ?all por -all.',
      };
    default:
      return {
        ...base,
        status: 'fail',
        evidence,
        explanation: 'O SPF termina em +all (ou all sem sinal), que autoriza qualquer servidor do mundo a enviar e-mail em nome do domínio.',
        fix: 'Troque +all por -all e liste apenas os seus servidores de envio.',
      };
  }
}

// ---------------------------------------------------------------- DMARC

function parseTags(record: string): Map<string, string> {
  const tags = new Map<string, string>();
  for (const part of record.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const key = part.slice(0, index).trim().toLowerCase();
    if (key && !tags.has(key)) tags.set(key, part.slice(index + 1).trim());
  }
  return tags;
}

async function checkDmarc(query: DohQuery, domain: string, signal: AbortSignal): Promise<ToolCheck> {
  const base = SCORED_BASE('dmarc');
  const response = await query(`_dmarc.${domain}`, 'TXT', signal);
  const records = txtRecords(response).filter((value) => /^\s*v=DMARC1\s*(;|$)/i.test(value));

  if (records.length === 0) {
    return {
      ...base,
      status: 'fail',
      evidence: 'Nenhum registro DMARC encontrado em _dmarc.',
      explanation: 'Sem DMARC, os provedores não sabem o que fazer com e-mails que se passam pelo seu domínio, e eles chegam à caixa de entrada.',
      fix: 'Publique um registro DMARC em _dmarc começando com p=none (com rua=) e, depois de acompanhar os relatórios, suba para quarantine e reject.',
    };
  }
  if (records.length > 1) {
    return {
      ...base,
      status: 'fail',
      evidence: short(records.map((record) => record.trim()).join(' | ')),
      explanation: `Há ${records.length} registros DMARC. Com mais de um, o DMARC é inválido e os provedores o ignoram.`,
      fix: 'Deixe um único registro DMARC em _dmarc.',
    };
  }

  const record = records[0].trim();
  const tags = parseTags(record);
  const policy = (tags.get('p') ?? '').toLowerCase();
  const hasRua = (tags.get('rua') ?? '') !== '';
  const pct = Number(tags.get('pct'));
  const warnings: string[] = [];
  if (!hasRua) {
    warnings.push(
      "Aviso: não há endereço 'rua' para receber relatórios, então você não saberá quem usa o seu domínio nem se e-mails legítimos estão sendo barrados.",
    );
  }
  if (tags.has('pct') && Number.isFinite(pct) && pct < 100) {
    warnings.push(`Aviso: pct=${pct}, então a política vale só para parte das mensagens.`);
  }
  const extra = warnings.length > 0 ? ` ${warnings.join(' ')}` : '';
  const withFix = (fix: string) => (!hasRua ? `${fix} Inclua rua=mailto:endereço para receber relatórios.` : fix);
  const evidence = short(record);

  switch (policy) {
    case 'reject':
      return {
        ...base,
        status: 'ok',
        evidence,
        explanation: `A política é reject: e-mails que se passam pelo seu domínio e falham na verificação são recusados.${extra}`,
        ...(hasRua ? {} : { fix: 'Inclua rua=mailto:endereço para receber relatórios.' }),
      };
    case 'quarantine':
      return {
        ...base,
        status: 'partial',
        evidence,
        explanation: `A política é quarantine: e-mails falsos vão para a pasta de spam, mas ainda são entregues.${extra}`,
        fix: withFix('Depois de acompanhar os relatórios, mude a política para p=reject.'),
      };
    case 'none':
      return {
        ...base,
        status: 'weak',
        evidence,
        explanation: `DMARC em modo 'none': os provedores recebem e-mails falsos com o seu nome e não fazem nada.${extra}`,
        fix: withFix("Mude a política para p=quarantine e depois p=reject."),
      };
    default:
      return {
        ...base,
        status: 'fail',
        evidence,
        explanation: `O registro DMARC não tem uma política p= válida (reject, quarantine ou none), então os provedores o ignoram.${extra}`,
        fix: withFix('Defina p=none, p=quarantine ou p=reject.'),
      };
  }
}

// ---------------------------------------------------------------- DKIM

async function checkDkim(
  query: DohQuery,
  domain: string,
  signal: AbortSignal,
  selectors: readonly string[],
): Promise<ToolCheck> {
  const base = SCORED_BASE('dkim');
  const results = await Promise.allSettled(
    selectors.map((selector) => query(`${selector}._domainkey.${domain}`, 'TXT', signal)),
  );
  const found: string[] = [];
  results.forEach((result, index) => {
    if (result.status !== 'fulfilled') return;
    const hasKey = txtRecords(result.value).some((value) => {
      const tags = parseTags(value);
      return (tags.get('p') ?? '') !== '' && (!tags.has('v') || (tags.get('v') ?? '').toUpperCase() === 'DKIM1');
    });
    if (hasKey) found.push(selectors[index]);
  });

  if (found.length > 0) {
    return {
      ...base,
      status: 'ok',
      evidence: short(`Chave DKIM encontrada no(s) seletor(es): ${found.join(', ')}.`),
      explanation: 'Há chave DKIM publicada: os provedores conseguem confirmar que a mensagem foi assinada pelo seu domínio.',
    };
  }
  const failures = results.filter((result) => result.status === 'rejected').length;
  return {
    ...base,
    status: 'not_verified',
    evidence: short(
      `Nenhuma chave DKIM nos seletores comuns (${selectors.join(', ')})${failures > 0 ? `; ${failures} consulta(s) sem resposta` : ''}.`,
    ),
    explanation:
      'Não dá para listar todos os seletores DKIM de um domínio. Sem chave nos nomes mais comuns, não conseguimos afirmar que não existe, então este item ficou fora da nota.',
    fix: 'Confirme com o seu provedor de e-mail se a assinatura DKIM está ativada e qual é o seletor.',
  };
}

// ---------------------------------------------------------------- DNSSEC

async function checkDnssec(query: DohQuery, domain: string, signal: AbortSignal): Promise<ToolCheck> {
  const base = SCORED_BASE('dnssec');
  const response = await query(domain, 'DS', signal, { dnssec: true });
  const records = response.answers.filter((answer) => answer.type === DNS_TYPE_CODE.DS);

  if (records.length === 0) {
    return {
      ...base,
      status: 'fail',
      evidence: 'Nenhum registro DS no domínio pai.',
      explanation: 'O domínio não é assinado com DNSSEC: um atacante com acesso à rede pode, em alguns cenários, desviar visitantes para um servidor falso.',
      fix: 'Ative o DNSSEC no seu provedor de DNS e publique o registro DS no registro.br (ou no registrador do domínio).',
    };
  }
  const evidence = short(`DS: ${records.slice(0, 3).map((record) => record.data).join(' | ')}; validado pelo resolvedor (AD): ${response.ad ? 'sim' : 'não'}`);
  if (!response.ad) {
    return {
      ...base,
      status: 'not_verified',
      evidence,
      explanation: 'Há registro DS, mas o resolvedor consultado não confirmou a validação da cadeia (flag AD). Este item ficou fora da nota.',
    };
  }
  return {
    ...base,
    status: 'ok',
    evidence,
    explanation: 'O domínio é assinado com DNSSEC e a cadeia de confiança foi validada.',
  };
}

// ---------------------------------------------------------------- CAA

function describeCaa(data: string): string {
  // Alguns resolvedores devolvem o tipo CAA em formato genérico: \# <tamanho> <hex>.
  const generic = /^\\#\s+\d+\s+([0-9a-f\s]+)$/i.exec(data.trim());
  if (!generic) return data;
  const bytes = Buffer.from(generic[1].replace(/\s+/g, ''), 'hex');
  if (bytes.length < 2 || 2 + bytes[1] > bytes.length) return data;
  const tag = bytes.subarray(2, 2 + bytes[1]).toString('ascii');
  const value = bytes.subarray(2 + bytes[1]).toString('utf8');
  return `${bytes[0]} ${tag} "${value}"`;
}

async function checkCaa(query: DohQuery, domain: string, signal: AbortSignal): Promise<ToolCheck> {
  const base = SCORED_BASE('caa');
  const response = await query(domain, 'CAA', signal);
  const records = response.answers.filter((answer) => answer.type === DNS_TYPE_CODE.CAA);
  if (records.length === 0) {
    return {
      ...base,
      status: 'partial',
      evidence: 'Nenhum registro CAA encontrado.',
      explanation: 'Sem CAA, qualquer autoridade certificadora pode emitir certificado para o seu domínio. É um aviso leve.',
      fix: 'Publique um registro CAA limitando a emissão às autoridades que você usa.',
    };
  }
  return {
    ...base,
    status: 'ok',
    evidence: short(records.slice(0, 5).map((record) => describeCaa(record.data)).join('; ')),
    explanation: 'Só as autoridades certificadoras listadas podem emitir certificado para o domínio.',
  };
}

// ---------------------------------------------------------------- MTA-STS (informativo)

async function checkMtaSts(query: DohQuery, domain: string, signal: AbortSignal): Promise<ToolCheck> {
  const base = UNSCORED_BASE('mtasts');
  const response = await query(`_mta-sts.${domain}`, 'TXT', signal);
  const record = txtRecords(response).find((value) => /^\s*v=STSv1\s*(;|$)/i.test(value));
  if (record) {
    return {
      ...base,
      status: 'info',
      evidence: short(record.trim()),
      explanation: 'O domínio publica uma política MTA-STS: servidores compatíveis enviam e-mail para ele só por conexão criptografada. É um bônus e não entra na nota.',
    };
  }
  return {
    ...base,
    status: 'info',
    evidence: 'Nenhum registro MTA-STS encontrado.',
    explanation: 'O MTA-STS não está configurado. É informativo e não entra na nota.',
  };
}

// ---------------------------------------------------------------- runner

export interface DomainRunnerOptions {
  /** Padrão: fetch global. Injetável nos testes (sem rede). */
  fetchFn?: DohFetch;
  providers?: readonly DohProvider[];
  /** Orçamento de cada verificação, com reserva (padrão 5000 ms). */
  checkTimeoutMs?: number;
  primaryShare?: number;
  dkimSelectors?: readonly string[];
}

/** Chamada para ação neutra: os pacotes e o monitoramento da especificação ainda não estão publicados. */
const CTA_LOW = { label: 'Corrigir estes alertas com um especialista', href: '/contato' } as const;
const CTA_HIGH = { label: 'Falar com especialista', href: '/contato' } as const;

const MAIL_NOTE =
  ' Mesmo sem receber e-mail, um domínio ainda pode ser usado por golpistas para enviar mensagens falsas.';

export function createDomainRunner(options: DomainRunnerOptions = {}): ToolRunner {
  const fetchFn: DohFetch = options.fetchFn ?? ((url, init) => fetch(url, init));
  const query = createDohClient({
    fetchFn,
    providers: options.providers,
    checkTimeoutMs: options.checkTimeoutMs,
    primaryShare: options.primaryShare,
  });
  const selectors = options.dkimSelectors ?? DKIM_SELECTORS;

  const runner: ToolRunner = async (context: ToolContext): Promise<ToolRunnerOutput> => {
    const { signal } = context;
    // SPF, DMARC e os demais valem para o domínio principal, mesmo que o visitante tenha digitado um subdomínio.
    const domain = context.registrableDomain;

    // Cada verificação é anunciada ao fluxo ao vivo assim que termina (cópia: o texto final pode ganhar um aviso depois).
    const announce = (check: ToolCheck): ToolCheck => {
      context.onCheck?.({ ...check });
      return check;
    };

    const exists = announce(await guarded(UNSCORED_BASE('exists'), signal, () => checkExists(query, domain, signal)));

    const mxBase = SCORED_BASE('mx');
    const mail: { state: MailState } = { state: 'unknown' };
    const [mx, spf, dmarc, dkim, dnssec, caa, mtasts] = await Promise.all([
      guarded(mxBase, signal, async () => {
        const result = await checkMx(query, domain, signal);
        mail.state = result.mail;
        return result.check;
      }).then(announce),
      guarded(SCORED_BASE('spf'), signal, () => checkSpf(query, domain, signal)).then(announce),
      guarded(SCORED_BASE('dmarc'), signal, () => checkDmarc(query, domain, signal)).then(announce),
      guarded(SCORED_BASE('dkim'), signal, () => checkDkim(query, domain, signal, selectors)).then(announce),
      guarded(SCORED_BASE('dnssec'), signal, () => checkDnssec(query, domain, signal)).then(announce),
      guarded(SCORED_BASE('caa'), signal, () => checkCaa(query, domain, signal)).then(announce),
      guarded(UNSCORED_BASE('mtasts'), signal, () => checkMtaSts(query, domain, signal)).then(announce),
    ]);

    // "Ajusta os textos": sem MX, SPF e DMARC ainda importam, porque o domínio pode ser usado para enviar.
    if (mail.state === 'absent') {
      for (const check of [spf, dmarc]) {
        if (check.status === 'partial' || check.status === 'weak' || check.status === 'fail') {
          check.explanation += MAIL_NOTE;
        }
      }
    }

    const checks: ToolCheck[] = [];
    if (context.target !== domain) {
      checks.push({
        id: 'scope',
        label: LABELS.scope,
        weight: 0,
        status: 'info',
        evidence: domain,
        explanation: `Você digitou ${context.target}. SPF, DMARC, DKIM, DNSSEC e CAA valem para o domínio principal, ${domain}, e foi ele que analisamos.`,
      });
    }
    checks.push(exists, mx, spf, dmarc, dkim, dnssec, caa, mtasts);

    const scored = scoreChecks(checks);
    const notVerifiedIds = checks.filter((check) => check.status === 'not_verified').map((check) => check.id);
    return {
      score: scored ? scored.score : null,
      grade: scored ? scored.grade : null,
      checks,
      notVerified: notVerifiedIds,
      ...(scored ? { cta: scored.score < 75 ? { ...CTA_LOW } : { ...CTA_HIGH } } : {}),
    };
  };

  // Só consulta DoH em endpoints fixos: nunca conecta ao domínio testado.
  runner.connectsToTarget = false;
  return runner;
}

export type { DohResponse };
