import type { ReportNotice } from '../config/report-notice';
import { validateCompany, validateEmail, validateName } from '../../server-lib/lead/fields';
import { parseError, type ToolClientError, type ToolId } from './toolsClient';

/**
 * Cliente do relatório por e-mail (POST /api/lead). A tela só mostra o formulário se o recurso estiver ligado
 * (variável de build) E houver um aviso aprovado em src/config/report-notice.ts.
 */

export type ReportOutcome = { ok: true } | { ok: false; error: ToolClientError };

/** Aviso mínimo para existir: sem versão, texto do checkbox ou resumo, o recurso fica desligado. */
export function usableNotice(notice: ReportNotice | null): notice is ReportNotice {
  return (
    !!notice &&
    typeof notice.version === 'string' &&
    notice.version.trim().length > 0 &&
    notice.version.length <= 40 &&
    notice.checkboxLabel.trim().length > 0 &&
    notice.summary.trim().length > 0 &&
    Array.isArray(notice.layers)
  );
}

/** Recurso ligado na tela: flag de build exatamente "true" E aviso aprovado presente. */
export function isReportUiEnabled(flag: unknown, notice: ReportNotice | null): notice is ReportNotice {
  return flag === 'true' && usableNotice(notice);
}

const MESSAGES = {
  name: 'Informe seu nome (de 2 a 100 caracteres, só letras, espaços, apóstrofo, ponto e hífen).',
  email: 'Informe um e-mail válido.',
  company: 'O nome da empresa tem caracteres que não aceitamos. Deixe em branco ou corrija.',
  consent: 'Para receber o relatório por e-mail, é preciso marcar a autorização.',
  network: 'Não conseguimos falar com o servidor. Confira sua conexão e tente de novo.',
  invalid: 'O servidor devolveu uma resposta que não conseguimos ler. Tente novamente em instantes.',
} as const;

const fail = (code: string, message: string, status = 0): ReportOutcome => ({ ok: false, error: { code, status, message } });

async function post(body: unknown, fetchFn: typeof fetch, signal?: AbortSignal): Promise<ReportOutcome> {
  let response: Response;
  try {
    response = await fetchFn('/api/lead', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
  } catch (error) {
    if (signal?.aborted || (error instanceof DOMException && error.name === 'AbortError')) return fail('aborted', '');
    return fail('network_error', MESSAGES.network);
  }
  let json: unknown;
  try {
    json = await response.json();
  } catch {
    json = undefined;
  }
  if (!response.ok) return { ok: false, error: parseError(response.status, json) };
  if (!json || typeof json !== 'object' || (json as { ok?: unknown }).ok !== true) {
    return fail('invalid_response', MESSAGES.invalid, response.status);
  }
  return { ok: true };
}

export interface RequestReportOptions {
  tool: ToolId;
  target: string;
  name: string;
  email: string;
  company?: string;
  notice: ReportNotice;
  /** Estado do checkbox; só `true` conta. */
  consent: boolean;
  turnstileToken?: string;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
}

/** Valida no navegador (conveniência; o servidor valida de novo) e pede o relatório. Nunca envia sem o consentimento marcado. */
export async function requestReport(options: RequestReportOptions): Promise<ReportOutcome> {
  const name = validateName(options.name);
  if (!name) return fail('invalid_lead', MESSAGES.name);
  const email = validateEmail(options.email);
  if (!email) return fail('invalid_lead', MESSAGES.email);
  const company = validateCompany(options.company);
  if (company === null) return fail('invalid_lead', MESSAGES.company);
  if (options.consent !== true) return fail('consent_required', MESSAGES.consent);

  return post(
    {
      tool: options.tool,
      target: options.target,
      name,
      email,
      ...(company ? { company } : {}),
      consent: { accepted: true, noticeVersion: options.notice.version },
      ...(options.turnstileToken ? { turnstileToken: options.turnstileToken } : {}),
    },
    options.fetchFn ?? fetch,
    options.signal,
  );
}

export interface RevokeReportOptions {
  email: string;
  /** Token do link de revogação recebido no relatório (sem ele o servidor recusa). */
  token: string;
  turnstileToken?: string;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
}

/** Registra a revogação da autorização; o servidor só aceita com o token do link enviado no relatório. */
export async function revokeReport(options: RevokeReportOptions): Promise<ReportOutcome> {
  const email = validateEmail(options.email);
  if (!email) return fail('invalid_lead', MESSAGES.email);
  return post(
    { action: 'revoke', email, token: options.token, ...(options.turnstileToken ? { turnstileToken: options.turnstileToken } : {}) },
    options.fetchFn ?? fetch,
    options.signal,
  );
}

/** Pré-preenchimento a partir do link "refazer" do e-mail (?ferramenta=&dominio=). Só preenche; nunca executa o teste. */
export function parsePrefill(search: string): { tool: ToolId; target: string } | null {
  const params = new URLSearchParams(search);
  const tool = params.get('ferramenta');
  const target = params.get('dominio');
  if (tool !== 'domain' && tool !== 'headers' && tool !== 'cert') return null;
  if (!target || target.length > 253 || !/^[A-Za-z0-9.\-]+$/.test(target)) return null;
  return { tool, target };
}

/** Token do link "revogar" do relatório (#revogar=<exp>.<nonce>.<assinatura>, no fragmento: não vai em logs de servidor nem em Referer). Só valida o formato; quem confere é o servidor. */
export function parseRevokeToken(hash: string): string | null {
  const token = (hash.startsWith('#') ? new URLSearchParams(hash.slice(1)) : new URLSearchParams()).get('revogar');
  return token && /^\d{10}\.[0-9a-f]{32}\.[0-9a-f]{64}$/.test(token) ? token : null;
}
