import type { CheckStatus, Grade, ToolCheck, ToolId, ToolResult } from '../../server-lib/tools/types';

/**
 * Cliente da API das ferramentas grátis (POST /api/tools/<ferramenta>).
 * Só repassa o que a API devolveu: nada aqui calcula nota, conceito nem resultado.
 */

export type { CheckStatus, Grade, ToolCheck, ToolId, ToolResult };

export const TOOL_ORDER: readonly ToolId[] = ['domain', 'headers', 'cert'];

export interface ToolMeta {
  id: ToolId;
  nome: string;
  pergunta: string;
  campo: string;
  placeholder: string;
}

/** Textos de apresentação das ferramentas (descrevem o que é verificado, nunca um resultado). */
export const TOOL_META: Record<ToolId, ToolMeta> = {
  domain: {
    id: 'domain',
    nome: 'Domínio e e-mail',
    pergunta: 'Alguém consegue mandar e-mail falso em nome da sua empresa ou desviar o tráfego dela? Consultas DNS: SPF, DMARC, DKIM, DNSSEC e CAA.',
    campo: 'Domínio',
    placeholder: 'suaempresa.com.br',
  },
  headers: {
    id: 'headers',
    nome: 'Cabeçalhos de segurança',
    pergunta: 'O site tem as proteções básicas contra ataques que acontecem no navegador do visitante? Lê os cabeçalhos HTTP da página inicial.',
    campo: 'Endereço do site',
    placeholder: 'suaempresa.com.br',
  },
  cert: {
    id: 'cert',
    nome: 'Certificado HTTPS',
    pergunta: 'O cadeado do site está válido e bem configurado? Conexão TLS real: cadeia, nome, validade, versões do protocolo e chave.',
    campo: 'Endereço do site',
    placeholder: 'suaempresa.com.br',
  },
};

/** Códigos de erro próprios do cliente (a API usa os códigos de ToolErrorCode). */
export type ClientErrorCode = 'empty_target' | 'network_error' | 'invalid_response' | 'aborted';

export interface ToolClientError {
  code: string;
  status: number;
  message: string;
  retryAfterSeconds?: number;
}

export type ToolOutcome = { ok: true; result: ToolResult } | { ok: false; error: ToolClientError };

const CHECK_STATUS_SET: ReadonlySet<string> = new Set(['ok', 'partial', 'weak', 'fail', 'not_verified', 'info']);
const GRADE_SET: ReadonlySet<string> = new Set(['A', 'B', 'C', 'D', 'E', 'F']);

const FALLBACK_MESSAGES: Record<string, string> = {
  empty_target: 'Digite o endereço do site que você quer testar.',
  network_error: 'Não conseguimos falar com o servidor. Confira sua conexão e tente de novo.',
  invalid_response: 'O servidor devolveu uma resposta que não conseguimos ler. Tente novamente em instantes.',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCheck(value: unknown): value is ToolCheck {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.label === 'string' &&
    typeof value.status === 'string' &&
    CHECK_STATUS_SET.has(value.status) &&
    typeof value.weight === 'number' &&
    typeof value.evidence === 'string' &&
    typeof value.explanation === 'string' &&
    (value.fix === undefined || typeof value.fix === 'string')
  );
}

/** Confere o formato do corpo 200; resposta fora do contrato nunca é exibida. */
export function parseToolResult(body: unknown, expectedTool: ToolId): ToolResult | null {
  if (!isRecord(body)) return null;
  if (body.tool !== expectedTool) return null;
  if (typeof body.target !== 'string' || typeof body.checkedAt !== 'string' || typeof body.cached !== 'boolean') return null;
  if (Number.isNaN(Date.parse(body.checkedAt))) return null;
  const { score, grade } = body;
  if (score !== null && (typeof score !== 'number' || score < 0 || score > 100)) return null;
  if (grade !== null && (typeof grade !== 'string' || !GRADE_SET.has(grade))) return null;
  if ((score === null) !== (grade === null)) return null;
  if (!Array.isArray(body.checks) || !body.checks.every(isCheck)) return null;
  if (!Array.isArray(body.notVerified) || !body.notVerified.every((item) => typeof item === 'string')) return null;
  const cta = body.cta;
  if (cta !== undefined && !(isRecord(cta) && typeof cta.label === 'string' && typeof cta.href === 'string')) return null;
  return body as unknown as ToolResult;
}

export function parseError(status: number, body: unknown): ToolClientError {
  const error = isRecord(body) && isRecord(body.error) ? body.error : null;
  const code = typeof error?.code === 'string' ? error.code : 'invalid_response';
  const message =
    typeof error?.message === 'string' && error.message.length > 0
      ? error.message
      : FALLBACK_MESSAGES.invalid_response;
  const retry = error?.retryAfterSeconds;
  return {
    code,
    status,
    message,
    ...(typeof retry === 'number' && Number.isFinite(retry) && retry > 0 ? { retryAfterSeconds: Math.ceil(retry) } : {}),
  };
}

export interface RunToolOptions {
  tool: ToolId;
  target: string;
  /** Token do Turnstile; só existe quando o widget está ligado. */
  turnstileToken?: string;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
  /**
   * Quando informado, pede o fluxo ao vivo (NDJSON) e chama a função a cada evento REAL recebido do servidor.
   * Sem fluxo (cache, erro de validação, servidor que não abre o fluxo), a resposta JSON de sempre é usada.
   */
  onProgress?: (event: ProgressEvent) => void;
}

/** Eventos de progresso entregues à tela: só o que o servidor enviou. */
export type ProgressEvent = { type: 'start' } | { type: 'check'; check: ToolCheck };

const STREAM_CONTENT_TYPE = 'application/x-ndjson';
const MAX_STREAM_CHARS = 2_000_000;
const MAX_LIVE_CHECKS = 50;

const aborted = (): ToolOutcome => ({ ok: false, error: { code: 'aborted', status: 0, message: '' } });
const interrupted = (): ToolOutcome => ({
  ok: false,
  error: { code: 'network_error', status: 0, message: FALLBACK_MESSAGES.network_error },
});
const invalid = (status: number): ToolOutcome => ({
  ok: false,
  error: { code: 'invalid_response', status, message: FALLBACK_MESSAGES.invalid_response },
});

/** Lê o fluxo NDJSON: cada linha é um evento. Termina em `result` ou `error`; fluxo cortado antes disso é falha de conexão. */
async function readEventStream(
  response: Response,
  tool: ToolId,
  onProgress: (event: ProgressEvent) => void,
  signal?: AbortSignal,
): Promise<ToolOutcome> {
  let live = 0;
  const handleLine = (line: string): ToolOutcome | null => {
    if (!line.trim()) return null;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      return invalid(response.status);
    }
    if (!isRecord(event) || typeof event.type !== 'string') return invalid(response.status);
    switch (event.type) {
      case 'start':
        onProgress({ type: 'start' });
        return null;
      case 'check':
        if (!isCheck(event.check)) return invalid(response.status);
        if (live < MAX_LIVE_CHECKS) {
          live += 1;
          onProgress({ type: 'check', check: event.check });
        }
        return null;
      case 'result': {
        const result = parseToolResult(event.result, tool);
        return result ? { ok: true, result } : invalid(response.status);
      }
      case 'error': {
        const status = typeof event.status === 'number' ? event.status : 500;
        return { ok: false, error: parseError(status, { error: event.error }) };
      }
      default:
        return null; // evento de um tipo que esta versão não conhece: ignorado
    }
  };

  const decoder = new TextDecoder();
  let buffer = '';
  let total = 0;
  const feed = (chunk: string): ToolOutcome | null => {
    total += chunk.length;
    if (total > MAX_STREAM_CHARS) return invalid(response.status);
    buffer += chunk;
    let index = buffer.indexOf('\n');
    while (index >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      const outcome = handleLine(line);
      if (outcome) return outcome;
      index = buffer.indexOf('\n');
    }
    return null;
  };

  if (!response.body) {
    // Navegador sem leitura em fluxo: lê tudo e processa em ordem (sem progresso ao vivo, mas com o mesmo resultado).
    try {
      return feed(await response.text()) ?? handleLine(buffer) ?? interrupted();
    } catch {
      return signal?.aborted ? aborted() : interrupted();
    }
  }

  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const outcome = feed(decoder.decode(value, { stream: true }));
      if (outcome) {
        void reader.cancel().catch(() => undefined);
        return outcome;
      }
    }
    const tail = handleLine(buffer + decoder.decode());
    return tail ?? interrupted();
  } catch {
    return signal?.aborted ? aborted() : interrupted();
  }
}

export async function runTool(options: RunToolOptions): Promise<ToolOutcome> {
  const { tool, turnstileToken, signal } = options;
  const target = options.target.trim();
  if (target.length === 0) {
    return { ok: false, error: { code: 'empty_target', status: 0, message: FALLBACK_MESSAGES.empty_target } };
  }
  const fetchFn = options.fetchFn ?? fetch;

  let response: Response;
  try {
    response = await fetchFn(`/api/tools/${tool}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(options.onProgress ? { Accept: STREAM_CONTENT_TYPE } : {}),
      },
      body: JSON.stringify({ target, ...(turnstileToken ? { turnstileToken } : {}) }),
      signal,
    });
  } catch (error) {
    if (signal?.aborted || (error instanceof DOMException && error.name === 'AbortError')) {
      return { ok: false, error: { code: 'aborted', status: 0, message: '' } };
    }
    return { ok: false, error: { code: 'network_error', status: 0, message: FALLBACK_MESSAGES.network_error } };
  }

  if (response.ok && options.onProgress && (response.headers.get('content-type') ?? '').toLowerCase().includes(STREAM_CONTENT_TYPE)) {
    return readEventStream(response, tool, options.onProgress, signal);
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }

  if (!response.ok) return { ok: false, error: parseError(response.status, body) };

  const result = parseToolResult(body, tool);
  if (!result) {
    return { ok: false, error: { code: 'invalid_response', status: response.status, message: FALLBACK_MESSAGES.invalid_response } };
  }
  return { ok: true, result };
}

export interface StatusInfo {
  label: string;
  /** Texto curto para leitor de tela e para quem não distingue cores. */
  symbol: string;
  className: string;
}

export const STATUS_INFO: Record<CheckStatus, StatusInfo> = {
  ok: { label: 'Ok', symbol: '✓', className: 'text-brand-green border-brand-green/40 bg-brand-green/10' },
  partial: { label: 'Parcial', symbol: '◐', className: 'text-yellow-400 border-yellow-400/40 bg-yellow-400/10' },
  weak: { label: 'Fraco', symbol: '!', className: 'text-orange-400 border-orange-400/40 bg-orange-400/10' },
  fail: { label: 'Falha', symbol: '✕', className: 'text-brand-alert border-brand-alert/40 bg-brand-alert/10' },
  not_verified: { label: 'Não verificado', symbol: '?', className: 'text-[#9CA3AF] border-brand-border bg-brand-bg-sec' },
  info: { label: 'Informativo', symbol: 'i', className: 'text-brand-cyan border-brand-cyan/40 bg-brand-cyan/10' },
};

export function gradeClass(grade: Grade): string {
  if (grade === 'A' || grade === 'B') return 'text-brand-green border-brand-green/40';
  if (grade === 'C') return 'text-yellow-400 border-yellow-400/40';
  return 'text-brand-alert border-brand-alert/40';
}

/** "verificado às HH:MM" no fuso do visitante. */
export function formatCheckedAt(iso: string, locale = 'pt-BR'): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
}

/** Só aceita caminho interno (ex.: /contato). Qualquer outra coisa vindo do CTA da API é ignorada. */
export function safeInternalHref(href: string): string | null {
  return /^\/(?!\/)[^\s\\]*$/.test(href) ? href : null;
}

/** "1 min 05 s" / "42 s" para a contagem regressiva do limite de testes. */
export function formatCountdown(totalSeconds: number): string {
  const seconds = Math.max(0, Math.ceil(totalSeconds));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `${minutes} min ${String(rest).padStart(2, '0')} s`;
}

/** Códigos em que vale mandar o visitante tentar de novo agora (falha passageira nossa ou da rede). */
export function isRetryable(error: ToolClientError): boolean {
  return ['network_error', 'invalid_response', 'target_timeout', 'target_unreachable', 'dns_unavailable',
    'service_unavailable', 'invalid_result', 'internal_error', 'captcha_failed', 'captcha_required'].includes(error.code);
}

export function isRateLimited(error: ToolClientError): boolean {
  return error.code === 'rate_limited_ip' || error.code === 'rate_limited_domain' || error.status === 429;
}

export const TURNSTILE_SCRIPT_URL = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';

/** Site key pública do Turnstile; vazia/ausente = widget desligado. */
export function normalizeSiteKey(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return /^[0-9A-Za-z_-]{8,64}$/.test(trimmed) ? trimmed : null;
}

export interface ClockEnv {
  now(): number;
  setInterval(fn: () => void, ms: number): number;
  clearInterval(id: number): void;
}

/**
 * Relógio de 1 s para o tempo decorrido e para a contagem regressiva do 429.
 * Com `until`, o timer se desliga sozinho ao chegar no prazo (sem loop permanente).
 */
export function startClock(onTick: (now: number) => void, until: number | undefined, env: ClockEnv): () => void {
  let id: number | null = null;
  const stop = () => {
    if (id !== null) {
      env.clearInterval(id);
      id = null;
    }
  };
  id = env.setInterval(() => {
    const now = env.now();
    onTick(now);
    if (until !== undefined && now >= until) stop();
  }, 1000);
  return stop;
}
