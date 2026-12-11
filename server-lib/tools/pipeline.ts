import { enforceDomainLimit, enforceIpLimits, hashIp, LIMITS } from './limits.js';
import type { PublicAddress, Resolver, SafeFetch } from './safe-fetch.js';
import { resolvePublicAddresses } from './safe-fetch.js';
import type { Store } from './store.js';
import { normalizeTarget } from './target.js';
import type { Environment } from './turnstile.js';
import { verifyTurnstile } from './turnstile.js';
import {
  CHECK_STATUSES,
  ERROR_CATALOG,
  GRADES,
  TOOL_IDS,
  ToolError,
  type ToolErrorBody,
  type ToolId,
  type ToolResult,
  type ToolRunnerOutput,
} from './types.js';

export interface ToolContext {
  tool: ToolId;
  /** Hostname normalizado e já validado. */
  target: string;
  registrableDomain: string;
  /**
   * Endereços A/AAAA do alvo, JÁ validados como públicos pelo pipeline (nenhum privado, loopback ou reservado).
   * Runners que abrem conexões próprias (ex.: TLS) devem conectar SÓ a estes IPs, mantendo o nome no SNI.
   * Vazio quando o runner declara `connectsToTarget: false`.
   */
  addresses: readonly PublicAddress[];
  /**
   * Único jeito permitido de acessar o alvo: SSRF-safe, com redirects revalidados.
   * Já vem ligado ao `signal` do prazo total: estourado o prazo, para de abrir conexões e derruba a em curso.
   */
  fetch: SafeFetch;
  /** Abortado quando o prazo total (12 s) estoura. Runners devem respeitá-lo em qualquer trabalho próprio. */
  signal: AbortSignal;
  now: () => Date;
}

/**
 * Verificação de uma ferramenta. `connectsToTarget: false` declara que o runner NUNCA conecta ao alvo (só consulta
 * serviços fixos, como DNS-over-HTTPS): então o pipeline não faz a pré-resolução A/AAAA do alvo pelo resolvedor
 * do sistema, que serve só para quem vai se conectar a ele. Omitido = true (comportamento seguro por padrão).
 */
export type ToolRunner = ((context: ToolContext) => Promise<ToolRunnerOutput>) & { connectsToTarget?: boolean };

export interface PipelineDeps {
  /** Verificações reais, por ferramenta. Ferramenta sem runner responde 501: nunca resultado inventado. */
  runners: Partial<Record<ToolId, ToolRunner>>;
  /** null = sem armazenamento disponível (produção sem Redis): falha fechada com 503. */
  store: Store | null;
  resolve: Resolver;
  safeFetch: SafeFetch;
  fetchFn: (input: string, init: RequestInit) => Promise<Response>;
  turnstileSecret: string | undefined;
  environment: Environment;
  ipSalt: string;
  now: () => Date;
  /** Prazo total por pedido (especificação: 12 s). */
  totalTimeoutMs: number;
}

export interface ToolHttpRequest {
  method: string;
  body: unknown;
  remoteIp: string;
}

export interface ToolHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: ToolResult | ToolErrorBody;
}

const BASE_HEADERS = { 'Cache-Control': 'no-store' };

function errorResponse(error: ToolError): ToolHttpResponse {
  const headers: Record<string, string> = { ...BASE_HEADERS };
  if (error.retryAfterSeconds !== undefined) headers['Retry-After'] = String(error.retryAfterSeconds);
  if (error.code === 'method_not_allowed') headers.Allow = 'POST';
  const body: ToolErrorBody = { error: { code: error.code, message: error.message } };
  if (error.retryAfterSeconds !== undefined) body.error.retryAfterSeconds = error.retryAfterSeconds;
  return { status: ERROR_CATALOG[error.code].status, headers, body };
}

function parseBody(body: unknown): Record<string, unknown> {
  let value = body;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      throw new ToolError('invalid_body');
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ToolError('invalid_body');
  return value as Record<string, unknown>;
}

function isText(value: unknown, max = 2000): value is string {
  return typeof value === 'string' && value.length <= max;
}

/** Confere o formato do que o runner devolveu e copia só os campos do contrato. Formato inesperado = falha, nunca exibido. */
export function sanitizeRunnerOutput(output: unknown): ToolRunnerOutput {
  const fail = (): never => {
    throw new ToolError('invalid_result');
  };
  if (!output || typeof output !== 'object') return fail();
  const raw = output as Record<string, unknown>;

  const { score, grade } = raw;
  if (score !== null && !(typeof score === 'number' && Number.isInteger(score) && score >= 0 && score <= 100)) fail();
  if (grade !== null && !(typeof grade === 'string' && (GRADES as readonly string[]).includes(grade))) fail();
  if ((score === null) !== (grade === null)) fail();

  if (!Array.isArray(raw.checks) || raw.checks.length === 0 || raw.checks.length > 50) fail();
  const checks = (raw.checks as unknown[]).map((item) => {
    const check = item as Record<string, unknown>;
    if (
      !check ||
      !isText(check.id, 64) ||
      !check.id ||
      !isText(check.label) ||
      !(CHECK_STATUSES as readonly string[]).includes(check.status as string) ||
      typeof check.weight !== 'number' ||
      !Number.isFinite(check.weight) ||
      check.weight < 0 ||
      !isText(check.evidence) ||
      !isText(check.explanation) ||
      (check.fix !== undefined && !isText(check.fix))
    ) {
      return fail();
    }
    return {
      id: check.id as string,
      label: check.label as string,
      status: check.status as ToolRunnerOutput['checks'][number]['status'],
      weight: check.weight as number,
      evidence: check.evidence as string,
      explanation: check.explanation as string,
      ...(check.fix !== undefined ? { fix: check.fix as string } : {}),
    };
  });

  // Nota só existe se alguma verificação real a sustenta.
  if (score !== null && !checks.some((check) => check.status !== 'not_verified' && check.status !== 'info')) fail();

  if (!Array.isArray(raw.notVerified) || raw.notVerified.length > 50 || !raw.notVerified.every((v) => isText(v, 64))) {
    return fail();
  }

  let cta: ToolRunnerOutput['cta'];
  if (raw.cta !== undefined) {
    const candidate = raw.cta as Record<string, unknown>;
    if (!candidate || !isText(candidate.label, 200) || !isText(candidate.href, 200) || !candidate.href.startsWith('/')) {
      return fail();
    }
    cta = { label: candidate.label as string, href: candidate.href as string };
  }

  return {
    score: score as number | null,
    grade: grade as ToolRunnerOutput['grade'],
    checks,
    notVerified: raw.notVerified as string[],
    ...(cta ? { cta } : {}),
  };
}

function cacheKey(tool: ToolId, hostname: string): string {
  return `cache:${tool}:${hostname}`;
}

async function readCache(store: Store, key: string, tool: ToolId, hostname: string): Promise<ToolResult | null> {
  try {
    const stored = await store.get(key);
    if (!stored) return null;
    const parsed = JSON.parse(stored) as ToolResult;
    if (parsed?.tool !== tool || parsed?.target !== hostname || typeof parsed.checkedAt !== 'string') return null;
    return { ...parsed, cached: true };
  } catch {
    return null; // cache com problema = cache vazio
  }
}

async function writeCache(store: Store, key: string, result: ToolResult): Promise<void> {
  try {
    await store.set(key, JSON.stringify({ ...result, cached: false }), LIMITS.cacheTtlSeconds);
  } catch {
    // falha ao gravar o cache não invalida o resultado
  }
}

/**
 * Roda a tarefa com prazo. Ao estourar, ABORTA o sinal (cancela transporte e próximos saltos) e rejeita com 504.
 * Só encerrar a resposta não bastaria: a requisição externa continuaria consumindo runtime.
 */
function runWithDeadline<T>(start: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
      reject(new ToolError('target_timeout'));
    }, ms);
    const task = start(controller.signal);
    task.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * Fluxo comum das três ferramentas. Ordem:
 * método → ferramenta → runner existe → limite por IP → validação do alvo → Turnstile →
 * cache → limite por domínio → [prazo total de 12 s: DNS público → runner] → conferência do resultado → cache.
 */
export async function handleToolRequest(
  deps: PipelineDeps,
  toolParam: string,
  request: ToolHttpRequest,
): Promise<ToolHttpResponse> {
  try {
    if (request.method !== 'POST') throw new ToolError('method_not_allowed');
    if (!(TOOL_IDS as readonly string[]).includes(toolParam)) throw new ToolError('unknown_tool');
    const tool = toolParam as ToolId;

    const runner = deps.runners[tool];
    if (!runner) throw new ToolError('not_implemented');
    if (!deps.store) throw new ToolError('service_unavailable');
    const store = deps.store;

    const remoteIp = request.remoteIp || 'unknown';
    await enforceIpLimits(store, hashIp(remoteIp, deps.ipSalt));

    const body = parseBody(request.body);
    const target = normalizeTarget(body.target);

    await verifyTurnstile({
      secret: deps.turnstileSecret,
      environment: deps.environment,
      token: body.turnstileToken,
      remoteIp,
      fetchFn: deps.fetchFn,
    });

    const key = cacheKey(tool, target.hostname);
    const cached = await readCache(store, key, tool, target.hostname);
    if (cached) return { status: 200, headers: { ...BASE_HEADERS }, body: cached };

    await enforceDomainLimit(store, target.registrableDomain);

    // A pré-validação de DNS e o runner dividem o MESMO prazo total (12 s) e o mesmo cancelamento.
    const output = await runWithDeadline(async (signal) => {
      // Falha cedo e com a mensagem certa (404/422) antes de gastar o runner. Erros daqui saem na hora.
      const addresses = runner.connectsToTarget !== false ? await resolvePublicAddresses(deps.resolve, target.hostname) : [];
      // dns.lookup não é cancelável: se terminou depois do prazo, o 504 já foi enviado e o runner nem começa.
      if (signal.aborted) throw new ToolError('target_timeout');
      return runner({
        tool,
        target: target.hostname,
        registrableDomain: target.registrableDomain,
        addresses,
        fetch: (url, options) => deps.safeFetch(url, { ...options, signal }),
        signal,
        now: deps.now,
      });
    }, deps.totalTimeoutMs);

    const result: ToolResult = {
      tool,
      target: target.hostname,
      checkedAt: deps.now().toISOString(),
      cached: false,
      ...sanitizeRunnerOutput(output),
    };
    await writeCache(store, key, result);
    return { status: 200, headers: { ...BASE_HEADERS }, body: result };
  } catch (error) {
    if (error instanceof ToolError) return errorResponse(error);
    console.error('tools: erro inesperado', error instanceof Error ? error.name : 'unknown');
    return errorResponse(new ToolError('internal_error'));
  }
}
