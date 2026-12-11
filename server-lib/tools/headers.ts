import type { ToolContext, ToolRunner } from './pipeline.js';
import { scoreChecks } from './scoring.js';
import { normalizeTarget } from './target.js';
import { ToolError, type ToolCheck, type ToolRunnerOutput } from './types.js';

/**
 * Ferramenta de cabeçalhos de segurança ("Parte 2 — Cabeçalhos de segurança" da especificação).
 *
 * UMA requisição GET real à página inicial em HTTPS, só por `context.fetch` (SSRF-safe, até 5 redirecionamentos
 * revalidados). Só os cabeçalhos da resposta final são analisados. É um GET (não HEAD, que muitos servidores tratam
 * diferente): o servidor pode começar a enviar o corpo, mas pedimos 0 bytes (`maxBytes: 0`), então o transporte fecha a
 * conexão assim que os cabeçalhos chegam e descarta o que vier. O corpo nunca é guardado, analisado nem exibido.
 */

export const WEIGHTS = {
  hsts: 20,
  csp: 20,
  framing: 15,
  nosniff: 10,
  referrer: 10,
  permissions: 10,
  cookies: 10,
  server_version: 5,
} as const;

export const HSTS_MIN_MAX_AGE = 15_552_000; // 180 dias

type ScoredId = keyof typeof WEIGHTS;
type InfoId = 'response' | 'coop' | 'corp' | 'cdn';
type Base = { id: string; label: string; weight: number };

const LABELS: Record<ScoredId | InfoId, string> = {
  hsts: 'Forçar HTTPS (HSTS)',
  csp: 'Política de conteúdo (CSP)',
  framing: 'Proteção contra clickjacking',
  nosniff: 'Tipo de conteúdo (nosniff)',
  referrer: 'Origem das visitas (Referrer-Policy)',
  permissions: 'Permissões do navegador (Permissions-Policy)',
  cookies: 'Cookies',
  server_version: 'Versão do servidor exposta',
  response: 'Resposta analisada',
  coop: 'Isolamento de janelas (COOP)',
  corp: 'Uso dos recursos por outros sites (CORP)',
  cdn: 'WAF/CDN reconhecida',
};

const scored = (id: ScoredId): Base => ({ id, label: LABELS[id], weight: WEIGHTS[id] });
const unscored = (id: InfoId): Base => ({ id, label: LABELS[id], weight: 0 });

// ---------------------------------------------------------------- texto vindo do servidor testado (não confiável)

const MAX_VALUE = 300;
/** Valor de cabeçalho para exibir: sem caracteres de controle e com tamanho limitado. */
function clean(text: string, max = MAX_VALUE): string {
  const plain = text.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return plain.length > max ? `${plain.slice(0, max - 1)}…` : plain;
}

function check(
  base: Base,
  status: ToolCheck['status'],
  evidence: string,
  explanation: string,
  fix?: string,
): ToolCheck {
  return { ...base, status, evidence, explanation, ...(fix ? { fix } : {}) };
}

function notVerified(base: Base, why: string): ToolCheck {
  return check(
    base,
    'not_verified',
    why,
    'Não foi possível verificar este item agora, então ele ficou fora da nota. Tente de novo mais tarde.',
  );
}

// ---------------------------------------------------------------- cabeçalhos

type RawHeaders = Record<string, string | string[] | undefined>;

class HeaderBag {
  private readonly map = new Map<string, string[]>();

  constructor(raw: RawHeaders) {
    for (const [name, value] of Object.entries(raw)) {
      if (value === undefined) continue;
      const list = (Array.isArray(value) ? value : [value]).filter((item): item is string => typeof item === 'string');
      const key = name.toLowerCase();
      this.map.set(key, [...(this.map.get(key) ?? []), ...list]);
    }
  }

  /** Cada ocorrência do cabeçalho, sem juntar nem perder nenhuma (Set-Cookie chega como lista). */
  all(name: string): string[] {
    return this.map.get(name.toLowerCase()) ?? [];
  }

  has(name: string): boolean {
    return this.map.has(name.toLowerCase());
  }

  /** Valor para exibição: todas as ocorrências, separadas por " | ". */
  shown(name: string): string {
    return clean(this.all(name).join(' | '));
  }
}

// ---------------------------------------------------------------- HSTS

function parseHsts(raw: string): { maxAge: number | null; includeSubDomains: boolean } {
  let maxAge: number | null = null;
  let seenMaxAge = false;
  let includeSubDomains = false;
  for (const part of raw.split(';')) {
    const directive = part.trim();
    if (!directive) continue;
    const eq = directive.indexOf('=');
    const name = (eq === -1 ? directive : directive.slice(0, eq)).trim().toLowerCase();
    let value = eq === -1 ? '' : directive.slice(eq + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    if (name === 'max-age') {
      if (seenMaxAge) return { maxAge: null, includeSubDomains: false }; // diretiva repetida: o navegador ignora o cabeçalho
      seenMaxAge = true;
      maxAge = /^\d+$/.test(value) ? Number(value) : null;
    } else if (name === 'includesubdomains') {
      includeSubDomains = true;
    }
  }
  return { maxAge, includeSubDomains };
}

function checkHsts(headers: HeaderBag, finalIsHttps: boolean): ToolCheck {
  const base = scored('hsts');
  const fix = 'Envie `Strict-Transport-Security: max-age=31536000; includeSubDomains` nas respostas HTTPS.';
  if (!finalIsHttps) {
    return check(
      base,
      'fail',
      'A página final foi entregue por HTTP, sem criptografia.',
      'O navegador ignora o HSTS recebido por HTTP e o visitante pode ser interceptado. Entregue a página por HTTPS.',
      fix,
    );
  }
  const values = headers.all('strict-transport-security');
  if (values.length === 0) {
    return check(
      base,
      'fail',
      'Cabeçalho ausente.',
      'Sem HSTS, o navegador pode abrir o site por HTTP na primeira visita e um atacante na rede consegue interceptar a conexão.',
      fix,
    );
  }
  // O navegador usa só o primeiro cabeçalho (RFC 6797 §8.1). Múltiplos chegam como lista ou separados por vírgula.
  const first = values[0].split(',')[0];
  const parsed = parseHsts(first);
  const evidence = headers.shown('strict-transport-security');
  if (parsed.maxAge === null || parsed.maxAge === 0) {
    return check(
      base,
      'fail',
      evidence,
      parsed.maxAge === 0
        ? 'Com `max-age=0` o HSTS é desligado: o navegador esquece a regra.'
        : 'O cabeçalho não tem um `max-age` válido, então o navegador o ignora.',
      fix,
    );
  }
  const longEnough = parsed.maxAge >= HSTS_MIN_MAX_AGE;
  if (longEnough && parsed.includeSubDomains) {
    return check(base, 'ok', evidence, 'O navegador só acessa o site e os subdomínios por HTTPS, por pelo menos 180 dias.');
  }
  const gaps = [
    longEnough ? null : `\`max-age\` de ${Math.floor(parsed.maxAge / 86_400)} dias (o mínimo recomendado é 180)`,
    parsed.includeSubDomains ? null : 'sem `includeSubDomains`',
  ].filter(Boolean);
  return check(base, 'partial', evidence, `HSTS presente, mas incompleto: ${gaps.join(' e ')}.`, fix);
}

// ---------------------------------------------------------------- CSP

type Policy = Map<string, string[]>;

/** Cada cabeçalho pode trazer várias políticas separadas por vírgula; todas valem ao mesmo tempo. */
function parsePolicies(values: string[]): Policy[] {
  const policies: Policy[] = [];
  for (const value of values) {
    for (const piece of value.split(',')) {
      const policy: Policy = new Map();
      for (const part of piece.split(';')) {
        const tokens = part.trim().split(/\s+/).filter(Boolean);
        if (tokens.length === 0) continue;
        const name = tokens[0].toLowerCase();
        if (!policy.has(name)) policy.set(name, tokens.slice(1)); // diretiva repetida: vale a primeira
      }
      if (policy.size > 0) policies.push(policy);
    }
  }
  return policies;
}

// Gramática das fontes de uma diretiva (CSP3, "serialized source list"). Sem isso, um valor desconhecido
// poderia ser lido como restrição. O que não for reconhecido é tratado de forma CONSERVADORA (nunca "ok").
const SOURCE_KEYWORDS = new Set([
  "'unsafe-inline'",
  "'unsafe-eval'",
  "'strict-dynamic'",
  "'unsafe-hashes'",
  "'report-sample'",
  "'wasm-unsafe-eval'",
  "'unsafe-allow-redirects'",
  "'inline-speculation-rules'",
]);
const NONCE_SOURCE = /^'nonce-[A-Za-z0-9+/_-]+={0,2}'$/i;
const HASH_SOURCE = /^'sha(?:256|384|512)-[A-Za-z0-9+/_-]+={0,2}'$/i;
const SCHEME_SOURCE = /^[a-z][a-z0-9+.-]*:$/i;
const HOST_SOURCE =
  /^(?:[a-z][a-z0-9+.-]*:\/\/)?(\*|(?:\*\.)?[a-z0-9_-]+(?:\.[a-z0-9_-]+)*)(?::(?:\d{1,5}|\*))?(?:\/[^\s;,]*)?$/i;

type SourceKind = 'none' | 'self' | 'keyword' | 'nonce' | 'hash' | 'scheme' | 'host' | 'invalid';
interface Source {
  raw: string;
  kind: SourceKind;
  /** Host curinga puro (`*`, `https://*`): qualquer origem. */
  anyHost: boolean;
}

function classifySource(raw: string): Source {
  const lower = raw.toLowerCase();
  if (lower === "'none'") return { raw, kind: 'none', anyHost: false };
  if (lower === "'self'") return { raw, kind: 'self', anyHost: false };
  if (SOURCE_KEYWORDS.has(lower)) return { raw, kind: 'keyword', anyHost: false };
  if (NONCE_SOURCE.test(raw)) return { raw, kind: 'nonce', anyHost: false };
  if (HASH_SOURCE.test(raw)) return { raw, kind: 'hash', anyHost: false };
  if (SCHEME_SOURCE.test(raw)) return { raw, kind: 'scheme', anyHost: false };
  const host = HOST_SOURCE.exec(raw);
  if (host) return { raw, kind: 'host', anyHost: host[1] === '*' };
  return { raw, kind: 'invalid', anyHost: false };
}

/** Primeira diretiva definida da cadeia de fallback (CSP3: script-src-elem/-attr → script-src → default-src). */
function firstDefined(policy: Policy, names: string[]): string[] | undefined {
  for (const name of names) {
    const value = policy.get(name);
    if (value) return value;
  }
  return undefined;
}

/** Esquemas que liberam scripts de praticamente qualquer lugar. */
const OPEN_SCRIPT_SCHEMES = new Set(['http:', 'https:', 'data:']);

/**
 * Problemas que fazem uma política não restringir scripts de verdade. Lista vazia = política forte.
 * Avalia as diretivas EFETIVAS, cada uma com o seu fallback:
 *  - scripts de elemento (<script src> e inline): script-src-elem → script-src → default-src;
 *  - handlers de evento em atributos (onclick=...): script-src-attr → script-src → default-src;
 *  - eval: script-src → default-src.
 * Sem diretiva em alguma cadeia, ou com fonte ilegível, o resultado nunca é "forte".
 */
function scriptProblems(policy: Policy): string[] {
  const elemRaw = firstDefined(policy, ['script-src-elem', 'script-src', 'default-src']);
  const attrRaw = firstDefined(policy, ['script-src-attr', 'script-src', 'default-src']);
  const evalRaw = firstDefined(policy, ['script-src', 'default-src']);
  if (!elemRaw) return ['não limita de onde os scripts podem vir (sem `script-src-elem`, `script-src` nem `default-src`)'];

  const problems = new Set<string>();
  const analyze = (raw: string[], what: 'elem' | 'attr') => {
    const sources = raw.map(classifySource);
    const unreadable = sources.filter((source) => source.kind === 'invalid');
    if (unreadable.length > 0) {
      problems.add(`tem fonte que não conseguimos interpretar (${clean(unreadable.map((source) => source.raw).join(' '), 80)})`);
    }
    const lower = raw.map((token) => token.toLowerCase());
    const hasNonceOrHash = sources.some((source) => source.kind === 'nonce' || source.kind === 'hash');
    // CSP3: com nonce ou hash na lista, o navegador ignora 'unsafe-inline'.
    if (lower.includes("'unsafe-inline'") && !hasNonceOrHash) {
      problems.add(
        what === 'elem'
          ? "usa 'unsafe-inline' em scripts"
          : "libera handlers de evento em atributos ('unsafe-inline' em `script-src-attr`)",
      );
    }
    if (what === 'elem') {
      // Com 'strict-dynamic' o navegador ignora as fontes por endereço, então elas não abrem nada.
      const strictDynamic = lower.includes("'strict-dynamic'");
      const open = strictDynamic
        ? []
        : sources.filter(
            (source) => source.anyHost || (source.kind === 'scheme' && OPEN_SCRIPT_SCHEMES.has(source.raw.toLowerCase())),
          );
      if (open.length > 0) problems.add(`libera scripts de qualquer origem (${open.map((source) => source.raw).join(' ')})`);
    }
  };

  analyze(elemRaw, 'elem');
  if (attrRaw) analyze(attrRaw, 'attr');
  else problems.add('não limita handlers de evento em atributos (sem `script-src-attr`, `script-src` nem `default-src`)');
  if (evalRaw?.some((token) => token.toLowerCase() === "'unsafe-eval'")) problems.add("usa 'unsafe-eval'");
  return [...problems];
}

function checkCsp(headers: HeaderBag): ToolCheck {
  const base = scored('csp');
  const fix =
    "Defina uma `Content-Security-Policy` com `script-src` restrito (de preferência com nonce ou hash, sem 'unsafe-inline').";
  const enforced = parsePolicies(headers.all('content-security-policy'));
  const reportOnly = headers.has('content-security-policy-report-only');

  if (enforced.length === 0) {
    return check(
      base,
      'fail',
      reportOnly
        ? `Só em modo relatório: ${headers.shown('content-security-policy-report-only')}`
        : 'Cabeçalho ausente.',
      reportOnly
        ? 'A política está em `Report-Only`: ela só gera relatórios e não bloqueia nada. Sem política aplicada, um script injetado roda livremente.'
        : 'Sem Content-Security-Policy, um script malicioso injetado no site roda livremente e pode roubar dados de quem está navegando.',
      fix,
    );
  }

  // Todas as políticas aplicadas valem juntas (a mais restritiva decide), então basta uma forte para o site estar protegido.
  const analyses = enforced.map((policy) => scriptProblems(policy));
  const evidence = headers.shown('content-security-policy');
  const roNote = reportOnly ? ' Há também uma política em `Report-Only`, que não bloqueia nada.' : '';
  const best = analyses.reduce((a, b) => (b.length < a.length ? b : a));
  if (best.length === 0) {
    return check(
      base,
      'ok',
      evidence,
      `A política limita de onde os scripts podem vir e não depende de 'unsafe-inline'.${roNote}`,
    );
  }
  return check(base, 'partial', evidence, `Há CSP, mas ela é fraca para scripts: ${best.join('; ')}.${roNote}`, fix);
}

// ---------------------------------------------------------------- clickjacking

interface AncestorVerdict {
  restrictive: boolean;
  /** Fontes fora da gramática de frame-ancestors (ex.: 'unsafe-inline', 'nonce-x', 'sha256-…'). */
  invalid: string[];
}

/**
 * `frame-ancestors` segue a gramática de ancestor-source-list (CSP3 §6.4.2): `'none'` SOZINHO, ou uma ou mais fontes
 * que sejam esquema (`https:`), host (`exemplo.com.br`, `*.exemplo.com.br`, `*`) ou `'self'`.
 * Restringe de verdade só com `'none'`, `'self'` e hosts específicos. `*`, esquema solto e qualquer token fora da
 * gramática (palavras-chave como 'unsafe-inline', nonce, hash, 'none' misturado) NÃO contam como restrição.
 */
function assessFrameAncestors(tokens: string[]): AncestorVerdict | null {
  if (tokens.length === 0) return null; // diretiva vazia é inválida: o navegador a ignora
  const sources = tokens.map(classifySource);
  const invalid = sources
    .filter((source) => !['none', 'self', 'scheme', 'host'].includes(source.kind))
    .map((source) => source.raw);
  if (sources.length > 1 && sources.some((source) => source.kind === 'none')) invalid.push("'none' junto de outras fontes");
  if (invalid.length > 0) return { restrictive: false, invalid };
  if (sources.length === 1 && sources[0].kind === 'none') return { restrictive: true, invalid };
  const restrictive = sources.every((source) => source.kind === 'self' || (source.kind === 'host' && !source.anyHost));
  return { restrictive, invalid };
}

function checkFraming(headers: HeaderBag): ToolCheck {
  const base = scored('framing');
  const fix = "Envie `X-Frame-Options: DENY` (ou SAMEORIGIN) e/ou `Content-Security-Policy: frame-ancestors 'self'`.";
  const policies = parsePolicies(headers.all('content-security-policy'));
  const verdicts = policies
    .filter((policy) => policy.has('frame-ancestors'))
    .map((policy) => assessFrameAncestors(policy.get('frame-ancestors') ?? []))
    .filter((verdict): verdict is AncestorVerdict => verdict !== null);

  const xfoTokens = headers
    .all('x-frame-options')
    .flatMap((value) => value.split(','))
    .map((token) => token.trim().toUpperCase())
    .filter(Boolean);
  const xfoPresent = headers.has('x-frame-options');
  const xfoValid = xfoTokens.length > 0 && xfoTokens.every((t) => t === xfoTokens[0]) && ['DENY', 'SAMEORIGIN'].includes(xfoTokens[0]);

  const parts: string[] = [];
  if (xfoPresent) parts.push(`X-Frame-Options: ${headers.shown('x-frame-options')}`);
  const faShown = policies
    .filter((policy) => policy.has('frame-ancestors'))
    .map((policy) => `frame-ancestors ${(policy.get('frame-ancestors') ?? []).join(' ')}`.trim());
  if (faShown.length > 0) parts.push(clean(faShown.join(' | ')));
  const evidence = parts.length > 0 ? parts.join(' · ') : 'Nenhum dos dois cabeçalhos.';

  if (verdicts.length > 0) {
    // Os navegadores modernos seguem o frame-ancestors e ignoram o X-Frame-Options quando os dois existem.
    if (verdicts.some((verdict) => verdict.restrictive)) {
      return check(base, 'ok', evidence, 'A CSP restringe quais sites podem exibir esta página dentro de um quadro (frame-ancestors).');
    }
    if (xfoValid) {
      return check(
        base,
        'partial',
        evidence,
        'O `X-Frame-Options` protege navegadores antigos, mas o `frame-ancestors` da CSP libera qualquer site e é ele que os navegadores modernos seguem.',
        fix,
      );
    }
    const invalid = verdicts.flatMap((verdict) => verdict.invalid);
    return check(
      base,
      'fail',
      evidence,
      invalid.length > 0
        ? `O \`frame-ancestors\` tem valor que não é uma origem válida (${clean(invalid.join(' '), 80)}), então não contamos como proteção.`
        : 'O `frame-ancestors` da CSP libera qualquer site (ou não restringe nada), então outro site pode exibir esta página escondida num quadro.',
      fix,
    );
  }
  if (xfoValid) {
    return check(base, 'ok', evidence, `O \`X-Frame-Options: ${xfoTokens[0]}\` impede que outros sites exibam esta página num quadro.`);
  }
  const roHasFa = parsePolicies(headers.all('content-security-policy-report-only')).some((policy) => policy.has('frame-ancestors'));
  const why = xfoPresent
    ? 'O valor do `X-Frame-Options` é inválido ou conflitante (só DENY e SAMEORIGIN valem), então o navegador o ignora.'
    : roHasFa
      ? 'O `frame-ancestors` só aparece na CSP em modo relatório, que não bloqueia nada, e não há `X-Frame-Options`.'
      : 'Sem proteção, outro site pode exibir esta página escondida num quadro e enganar o visitante para clicar (clickjacking).';
  return check(base, 'fail', evidence, why, fix);
}

// ---------------------------------------------------------------- nosniff

function checkNosniff(headers: HeaderBag): ToolCheck {
  const base = scored('nosniff');
  const fix = 'Envie `X-Content-Type-Options: nosniff`.';
  const values = headers.all('x-content-type-options');
  if (values.length === 0) {
    return check(base, 'fail', 'Cabeçalho ausente.', 'Sem `nosniff`, o navegador pode tratar um arquivo como outro tipo e executá-lo.', fix);
  }
  const first = values[0].split(',')[0].trim().toLowerCase(); // o navegador considera o primeiro valor
  if (first === 'nosniff') {
    return check(base, 'ok', headers.shown('x-content-type-options'), 'O navegador respeita o tipo de conteúdo declarado e não tenta adivinhar.');
  }
  return check(
    base,
    'fail',
    headers.shown('x-content-type-options'),
    'O valor não é `nosniff`, então o navegador o ignora e continua adivinhando o tipo dos arquivos.',
    fix,
  );
}

// ---------------------------------------------------------------- Referrer-Policy

const REFERRER_OK = new Set(['strict-origin-when-cross-origin', 'strict-origin', 'same-origin', 'no-referrer']);
const REFERRER_WEAK = new Set(['unsafe-url', 'no-referrer-when-downgrade']);
const REFERRER_ORIGIN_ONLY = new Set(['origin', 'origin-when-cross-origin']);
const REFERRER_KNOWN = new Set([...REFERRER_OK, ...REFERRER_WEAK, ...REFERRER_ORIGIN_ONLY]);

function checkReferrer(headers: HeaderBag): ToolCheck {
  const base = scored('referrer');
  const fix = 'Envie `Referrer-Policy: strict-origin-when-cross-origin` (ou `no-referrer`).';
  const values = headers.all('referrer-policy');
  if (values.length === 0) {
    return check(
      base,
      'partial',
      'Cabeçalho ausente.',
      'Sem o cabeçalho, o navegador aplica o padrão dele, que já é razoável, mas varia entre navegadores.',
      fix,
    );
  }
  const evidence = headers.shown('referrer-policy');
  // Lista separada por vírgula: o navegador usa o ÚLTIMO valor que reconhece.
  const tokens = values.flatMap((value) => value.split(',')).map((token) => token.trim().toLowerCase()).filter(Boolean);
  const effective = [...tokens].reverse().find((token) => REFERRER_KNOWN.has(token));
  if (!effective) {
    return check(base, 'partial', evidence, 'Nenhum valor do cabeçalho é reconhecido, então vale o padrão do navegador.', fix);
  }
  if (REFERRER_OK.has(effective)) {
    return check(base, 'ok', evidence, 'O endereço completo das suas páginas não vaza para outros sites.');
  }
  if (REFERRER_WEAK.has(effective)) {
    return check(
      base,
      'weak',
      evidence,
      `Com \`${effective}\`, o endereço completo da página (inclusive parâmetros) pode ser enviado a outros sites.`,
      fix,
    );
  }
  return check(
    base,
    'partial',
    evidence,
    `Com \`${effective}\`, outros sites recebem a origem do seu site (sem o caminho), mesmo vindo de um link externo.`,
    fix,
  );
}

// ---------------------------------------------------------------- Permissions-Policy

function checkPermissions(headers: HeaderBag): ToolCheck {
  const base = scored('permissions');
  const fix = 'Envie `Permissions-Policy` desligando o que o site não usa, por exemplo `camera=(), microphone=(), geolocation=()`.';
  const values = headers.all('permissions-policy').filter((value) => value.trim() !== '');
  if (values.length === 0) {
    return check(
      base,
      'fail',
      headers.has('permissions-policy') ? 'Cabeçalho presente, mas vazio.' : 'Cabeçalho ausente.',
      'Sem Permissions-Policy, recursos como câmera, microfone e localização ficam liberados para o site e para qualquer conteúdo incorporado nele.',
      fix,
    );
  }
  return check(base, 'ok', headers.shown('permissions-policy'), 'O site define quais recursos do navegador ele e os conteúdos incorporados podem usar.');
}

// ---------------------------------------------------------------- cookies

interface Cookie {
  name: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite: boolean;
}

function parseCookie(line: string): Cookie | null {
  const parts = line.split(';');
  const pair = parts[0] ?? '';
  const eq = pair.indexOf('=');
  if (eq === -1) return null; // sem "nome=valor", o navegador descarta
  const name = pair.slice(0, eq).trim();
  if (!name) return null;
  const cookie: Cookie = { name, secure: false, httpOnly: false, sameSite: false };
  for (const attribute of parts.slice(1)) {
    const at = attribute.indexOf('=');
    const key = (at === -1 ? attribute : attribute.slice(0, at)).trim().toLowerCase();
    const value = at === -1 ? '' : attribute.slice(at + 1).trim().toLowerCase();
    if (key === 'secure') cookie.secure = true;
    else if (key === 'httponly') cookie.httpOnly = true;
    else if (key === 'samesite' && ['strict', 'lax', 'none'].includes(value)) cookie.sameSite = true;
  }
  return cookie;
}

const MAX_COOKIE_NAMES = 8;

function checkCookies(headers: HeaderBag): ToolCheck {
  const base = scored('cookies');
  const cookies = headers
    .all('set-cookie')
    .map(parseCookie)
    .filter((cookie): cookie is Cookie => cookie !== null);
  if (cookies.length === 0) {
    return notVerified(base, 'A página inicial não definiu cookies, então não há o que avaliar.');
  }
  const gaps = cookies
    .map((cookie) => ({
      name: cookie.name,
      missing: [!cookie.secure && 'Secure', !cookie.httpOnly && 'HttpOnly', !cookie.sameSite && 'SameSite'].filter(Boolean) as string[],
    }))
    .filter((cookie) => cookie.missing.length > 0);
  // Nunca exibimos o valor do cookie, só o nome.
  if (gaps.length === 0) {
    return check(base, 'ok', `${cookies.length} cookie(s), todos com Secure, HttpOnly e SameSite.`, 'Os cookies são enviados só por HTTPS, não ficam acessíveis a scripts e têm política contra envio entre sites.');
  }
  const listed = gaps
    .slice(0, MAX_COOKIE_NAMES)
    .map((cookie) => `${clean(cookie.name, 60)} (sem ${cookie.missing.join(', ')})`)
    .join('; ');
  const more = gaps.length > MAX_COOKIE_NAMES ? `; e mais ${gaps.length - MAX_COOKIE_NAMES}` : '';
  return check(
    base,
    'partial',
    `${gaps.length} de ${cookies.length} cookie(s) incompleto(s): ${listed}${more}.`,
    'Cookie sem `Secure` pode vazar por HTTP, sem `HttpOnly` pode ser lido por um script injetado, e sem `SameSite` pode ser enviado em pedidos de outros sites.',
    'Adicione `Secure; HttpOnly; SameSite=Lax` (ou Strict) a cada cookie. Cookies que o seu próprio script precisa ler podem ficar sem HttpOnly, de propósito.',
  );
}

// ---------------------------------------------------------------- versão do servidor

/** "nginx/1.18.0", "PHP/7.4", "Apache/2.4.41 (Ubuntu)", "Express 4.17.1". "ECS (nyb/1D2A)" e "cloudflare" não são versão. */
const VERSIONED = /\/\s*v?\d+(?:[._-]\d+)*(?![\w])|(?<![\w.])\d+\.\d+(?:\.\d+)*/i;

function checkServerVersion(headers: HeaderBag): ToolCheck {
  const base = scored('server_version');
  const present = ['server', 'x-powered-by'].filter((name) => headers.has(name));
  const exposed = present.filter((name) => headers.all(name).some((value) => VERSIONED.test(value)));
  const evidence =
    present.length === 0
      ? 'Nenhum dos dois cabeçalhos.'
      : present.map((name) => `${name === 'server' ? 'Server' : 'X-Powered-By'}: ${headers.shown(name)}`).join(' · ');
  if (exposed.length === 0) {
    return check(base, 'ok', evidence, 'O servidor não anuncia o número de versão do software.');
  }
  return check(
    base,
    'fail',
    evidence,
    'Anunciar a versão ajuda um atacante a procurar falhas conhecidas daquela versão exata.',
    'Remova o número de versão de `Server` e `X-Powered-By` (ou o próprio `X-Powered-By`).',
  );
}

// ---------------------------------------------------------------- informativos (fora da nota)

function checkIsolation(headers: HeaderBag, id: 'coop' | 'corp', header: string): ToolCheck {
  const base = unscored(id);
  const shown = headers.shown(header);
  return check(
    base,
    'info',
    headers.has(header) ? shown : 'Cabeçalho ausente.',
    id === 'coop'
      ? 'Informativo, fora da nota: isola a janela do site de outras janelas abertas pelo navegador (`same-origin` é o valor mais forte).'
      : 'Informativo, fora da nota: controla se outros sites podem carregar os recursos deste (`same-origin` ou `same-site` restringem).',
  );
}

function detectCdn(headers: HeaderBag): { name: string; via: string } | null {
  const server = headers.all('server').join(' ').toLowerCase();
  if (headers.has('cf-ray')) return { name: 'Cloudflare', via: 'cf-ray' };
  if (server.includes('cloudflare')) return { name: 'Cloudflare', via: 'Server: cloudflare' };
  for (const name of ['x-akamai-transformed', 'akamai-grn', 'x-akamai-request-id']) {
    if (headers.has(name)) return { name: 'Akamai', via: name };
  }
  if (/akamaighost|akamainetstorage/.test(server)) return { name: 'Akamai', via: 'Server' };
  for (const name of ['x-fastly-request-id', 'fastly-debug-digest']) {
    if (headers.has(name)) return { name: 'Fastly', via: name };
  }
  if (headers.all('x-served-by').some((value) => /^cache-/i.test(value.trim()))) return { name: 'Fastly', via: 'x-served-by' };
  return null;
}

function checkCdn(headers: HeaderBag): ToolCheck {
  const base = unscored('cdn');
  const found = detectCdn(headers);
  if (found) {
    return check(base, 'info', `${found.name} (pelo cabeçalho ${found.via})`, 'Informativo, fora da nota: o site passa por esta rede de proteção e entrega.');
  }
  return check(
    base,
    'info',
    'Cloudflare, Akamai e Fastly não detectadas.',
    'Informativo, fora da nota: não encontramos sinais destas três redes nos cabeçalhos. O site pode usar outra, ou nenhuma.',
  );
}

// ---------------------------------------------------------------- resposta analisada

function describeResponse(context: ToolContext, finalUrl: string, status: number, redirectCount: number): ToolCheck {
  const base = unscored('response');
  let shownUrl = finalUrl;
  let host = '';
  try {
    const url = new URL(finalUrl);
    host = url.hostname;
    shownUrl = `${url.protocol}//${url.host}${url.pathname}`; // sem parâmetros: podem carregar dados do visitante
  } catch {
    // mantém o texto
  }
  const notes: string[] = [
    'Só os cabeçalhos HTTP da resposta final foram lidos; o conteúdo da página não é pedido e políticas definidas dentro do HTML (meta) não são analisadas.',
  ];
  if (redirectCount > 0) notes.push(`A página inicial redirecionou ${redirectCount} vez(es) e analisamos a resposta final.`);
  try {
    if (host && normalizeTarget(host).registrableDomain !== context.registrableDomain) {
      notes.push(`Atenção: o redirecionamento levou a outro domínio (${clean(host, 80)}), então estes cabeçalhos são de lá.`);
    }
  } catch {
    // host que não é domínio testável: o próprio safeFetch já teria recusado
  }
  if (status >= 400) {
    notes.push(`O site respondeu HTTP ${status}: os cabeçalhos podem ser de uma página de erro ou de um firewall, não da página real.`);
  }
  return check(base, 'info', `HTTP ${status} em ${clean(shownUrl, 200)}`, notes.join(' '));
}

// ---------------------------------------------------------------- runner

export interface HeadersRunnerOptions {
  /** Prazo da requisição (padrão 5000 ms, o limite por verificação da especificação). */
  timeoutMs?: number;
}

const CTA_LOW = { label: 'Corrigir estes alertas com um especialista', href: '/contato' } as const;
const CTA_HIGH = { label: 'Falar com especialista', href: '/contato' } as const;

/** Executa uma verificação isolada: uma falha inesperada vira "não verificado" e nunca derruba as demais. */
export function isolated(base: Base, run: () => ToolCheck): ToolCheck {
  try {
    return run();
  } catch {
    return notVerified(base, 'Não foi possível interpretar o cabeçalho recebido.');
  }
}

export function createHeadersRunner(options: HeadersRunnerOptions = {}): ToolRunner {
  const timeoutMs = options.timeoutMs ?? 5000;

  return async function headersRunner(context: ToolContext): Promise<ToolRunnerOutput> {
    let result: Awaited<ReturnType<ToolContext['fetch']>>;
    try {
      // maxBytes 0: o transporte fecha a conexão ao receber os cabeçalhos; o corpo é descartado (nunca guardado nem analisado).
      result = await context.fetch(`https://${context.target}/`, { method: 'GET', timeoutMs, maxBytes: 0 });
    } catch (error) {
      if (context.signal.aborted) throw new ToolError('target_timeout');
      throw error instanceof ToolError ? error : new ToolError('target_unreachable');
    }
    if (context.signal.aborted) throw new ToolError('target_timeout');

    const headers = new HeaderBag(result.headers);
    const finalIsHttps = result.url.toLowerCase().startsWith('https://');

    const checks: ToolCheck[] = [
      describeResponse(context, result.url, result.status, result.redirects.length),
      isolated(scored('hsts'), () => checkHsts(headers, finalIsHttps)),
      isolated(scored('csp'), () => checkCsp(headers)),
      isolated(scored('framing'), () => checkFraming(headers)),
      isolated(scored('nosniff'), () => checkNosniff(headers)),
      isolated(scored('referrer'), () => checkReferrer(headers)),
      isolated(scored('permissions'), () => checkPermissions(headers)),
      isolated(scored('cookies'), () => checkCookies(headers)),
      isolated(scored('server_version'), () => checkServerVersion(headers)),
      isolated(unscored('coop'), () => checkIsolation(headers, 'coop', 'cross-origin-opener-policy')),
      isolated(unscored('corp'), () => checkIsolation(headers, 'corp', 'cross-origin-resource-policy')),
      isolated(unscored('cdn'), () => checkCdn(headers)),
    ];

    // A única espera de rede (a resposta do site) terminou: as verificações saem na ordem em que foram avaliadas.
    for (const check of checks) context.onCheck?.({ ...check });

    const total = scoreChecks(checks);
    return {
      score: total ? total.score : null,
      grade: total ? total.grade : null,
      checks,
      notVerified: checks.filter((item) => item.status === 'not_verified').map((item) => item.id),
      ...(total ? { cta: total.score < 75 ? { ...CTA_LOW } : { ...CTA_HIGH } } : {}),
    };
  };
}
