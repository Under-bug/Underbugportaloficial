import { createHash } from 'node:crypto';
import { hashIp } from '../tools/limits.js';
import type { Store } from '../tools/store.js';
import { normalizeTarget } from '../tools/target.js';
import type { Environment } from '../tools/turnstile.js';
import { verifyTurnstile } from '../tools/turnstile.js';
import { ERROR_CATALOG, TOOL_IDS, ToolError, type ToolErrorBody, type ToolId, type ToolResult } from '../tools/types.js';
import type { ReportConfig } from './config.js';
import { splitName, validateCompany, validateEmail, validateName } from './fields.js';
import type { HubSpotAdapter } from './hubspot.js';
import { buildReport } from './report.js';
import { createRevokeToken, verifyRevokeToken } from './revoke-token.js';

/** Duração da reserva do token enquanto o HubSpot responde (liberada se falhar). */
const REVOKE_RESERVATION_SECONDS = 120;

export const LEAD_LIMITS = { ipPerHour: 5, ipPerDay: 15, emailPerHour: 3 } as const;

export interface LeadDeps {
  /** null = recurso desligado ou incompleto: tudo responde 503 sem tocar em nada. */
  config: ReportConfig | null;
  hubspot: HubSpotAdapter | null;
  store: Store | null;
  fetchFn: (input: string, init: RequestInit) => Promise<Response>;
  turnstileSecret: string | undefined;
  environment: Environment;
  ipSalt: string;
  now: () => Date;
}

export interface LeadHttpRequest {
  method: string;
  body: unknown;
  remoteIp: string;
}

export interface LeadHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: { ok: true } | ToolErrorBody;
}

const BASE_HEADERS = { 'Cache-Control': 'no-store' };

function errorResponse(error: ToolError): LeadHttpResponse {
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

function emailHash(email: string, salt: string): string {
  return createHash('sha256').update(`${salt}|mail|${email}`).digest('hex').slice(0, 32);
}

async function counted(store: Store, key: string, ttl: number, max: number): Promise<void> {
  let count: number;
  let ttlSeconds: number;
  try {
    ({ count, ttlSeconds } = await store.incr(key, ttl));
  } catch {
    throw new ToolError('service_unavailable'); // sem contador confiável, sem pedido: falha fechada
  }
  if (count > max) throw new ToolError('rate_limited_report', ttlSeconds);
}

async function enforceLimits(store: Store, ipHash: string): Promise<void> {
  await counted(store, `rl:lead:ip:h:${ipHash}`, 3600, LEAD_LIMITS.ipPerHour);
  await counted(store, `rl:lead:ip:d:${ipHash}`, 86_400, LEAD_LIMITS.ipPerDay);
}

async function readResult(store: Store, tool: ToolId, hostname: string): Promise<ToolResult | null> {
  try {
    const stored = await store.get(`cache:${tool}:${hostname}`);
    if (!stored) return null;
    const parsed = JSON.parse(stored) as ToolResult;
    if (parsed?.tool !== tool || parsed?.target !== hostname || !Array.isArray(parsed.checks)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * POST /api/lead
 *  - action "send" (padrão): pede o relatório completo do teste recém-feito.
 *  - action "revoke": registra a revogação da autorização (só se o contato existir).
 *
 * Ordem: recurso ligado → método → limite por IP → corpo → Turnstile → limite por e-mail → validações →
 * (send) resultado em cache → HubSpot (contato, depois e-mail). Nada é gravado antes da autorização válida.
 * O resultado vem SEMPRE do cache do servidor: o visitante não consegue inventar nota, alertas nem texto.
 */
export async function handleLeadRequest(deps: LeadDeps, request: LeadHttpRequest): Promise<LeadHttpResponse> {
  try {
    const { config, hubspot, store } = deps;
    if (!config || !hubspot) throw new ToolError('report_disabled');
    if (request.method !== 'POST') throw new ToolError('method_not_allowed');
    if (!store) throw new ToolError('service_unavailable');

    await enforceLimits(store, hashIp(request.remoteIp || 'unknown', deps.ipSalt));
    const body = parseBody(request.body);

    await verifyTurnstile({
      secret: deps.turnstileSecret,
      environment: deps.environment,
      token: body.turnstileToken,
      remoteIp: request.remoteIp,
      fetchFn: deps.fetchFn,
    });

    const action = body.action === undefined ? 'send' : body.action;
    if (action !== 'send' && action !== 'revoke') throw new ToolError('invalid_body');

    const email = validateEmail(body.email);
    if (!email) throw new ToolError('invalid_lead');
    await counted(store, `rl:lead:em:h:${emailHash(email, deps.ipSalt)}`, 3600, LEAD_LIMITS.emailPerHour);
    const at = deps.now().toISOString();

    if (action === 'revoke') {
      // Sem token válido (assinado para ESTE e-mail, no prazo e ainda não usado) nada é alterado: quem só conhece o e-mail não revoga.
      const verified = verifyRevokeToken(config.tokenSecret, email, body.token, deps.now().getTime());
      if (!verified) throw new ToolError('invalid_token');
      // Reserva ATÔMICA do token (SET NX EX) antes de qualquer chamada ao HubSpot: pedidos concorrentes com o mesmo
      // link não passam juntos e, se o armazenamento falhar, não há revogação nem sucesso (fail-closed).
      const usedKey = `rv:used:${verified.nonce}`;
      let reserved: boolean;
      try {
        reserved = await store.setIfAbsent(usedKey, 'reserved', REVOKE_RESERVATION_SECONDS);
      } catch {
        throw new ToolError('service_unavailable');
      }
      if (!reserved) throw new ToolError('invalid_token');
      try {
        await hubspot.revokeConsent(email, at);
      } catch (error) {
        // Falha do HubSpot: libera a reserva para a pessoa tentar de novo. Se a liberação falhar, a reserva expira sozinha.
        try {
          await store.del(usedKey);
        } catch {
          console.error('lead: falha ao liberar reserva do token');
        }
        throw error;
      }
      // Confirmado: consome pelo prazo todo do token. Se não der para garantir o consumo, não declara sucesso
      // (a revogação já foi aplicada e é idempotente; um novo pedido depois da reserva expirar é inofensivo).
      try {
        await store.set(usedKey, 'used', verified.ttlSeconds);
      } catch {
        console.error('lead: falha ao consumir token');
        throw new ToolError('service_unavailable');
      }
      // Mesma resposta exista ou não o contato: não revela quem está cadastrado.
      return { status: 200, headers: { ...BASE_HEADERS }, body: { ok: true } };
    }

    const name = validateName(body.name);
    const company = validateCompany(body.company);
    if (!name || company === null) throw new ToolError('invalid_lead');

    // Consentimento: opcional para o site, mas obrigatório para este envio; só vale o booleano true e a versão exibida.
    const consent = body.consent as { accepted?: unknown; noticeVersion?: unknown } | undefined;
    if (!consent || typeof consent !== 'object' || consent.accepted !== true) throw new ToolError('consent_required');
    if (consent.noticeVersion !== config.noticeVersion) throw new ToolError('notice_outdated');

    if (typeof body.tool !== 'string' || !(TOOL_IDS as readonly string[]).includes(body.tool)) throw new ToolError('invalid_lead');
    const tool = body.tool as ToolId;
    let hostname: string;
    try {
      hostname = normalizeTarget(body.target).hostname;
    } catch {
      throw new ToolError('invalid_lead');
    }

    const result = await readResult(store, tool, hostname);
    if (!result) throw new ToolError('result_expired');

    const revokeToken = createRevokeToken(config.tokenSecret, email, deps.now().getTime());
    const report = buildReport(result, name, config.siteUrl, revokeToken);
    const { first, last } = splitName(name);

    await hubspot.upsertContact({
      email,
      firstName: first,
      ...(last ? { lastName: last } : {}),
      ...(company ? { company } : {}),
      tool: report.crm.tool,
      target: report.crm.target,
      score: report.crm.score,
      alerts: report.crm.alerts,
      consent: { version: config.noticeVersion, at },
    });

    // sendId evita envio duplicado do mesmo relatório (mesmo e-mail, ferramenta, domínio e verificação).
    const sendId = createHash('sha256').update(`${email}|${tool}|${hostname}|${result.checkedAt}`).digest('hex').slice(0, 32);
    await hubspot.sendReportEmail({ email, sendId, customProperties: report.customProperties });

    return { status: 200, headers: { ...BASE_HEADERS }, body: { ok: true } };
  } catch (error) {
    if (error instanceof ToolError) return errorResponse(error);
    console.error('lead: erro inesperado', error instanceof Error ? error.name : 'unknown');
    return errorResponse(new ToolError('internal_error'));
  }
}
