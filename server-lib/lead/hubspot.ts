import { ToolError } from '../tools/types.js';
import type { ReportConfig } from './config.js';

type FetchFn = (input: string, init: RequestInit) => Promise<Response>;

export interface ContactInput {
  email: string;
  firstName: string;
  lastName?: string;
  company?: string;
  tool: string;
  target: string;
  score: number | null;
  alerts: string[];
  consent: { version: string; at: string };
}

export interface HubSpotAdapter {
  /** Cria ou atualiza o contato (por e-mail) com os dados do teste e o registro do consentimento. */
  upsertContact(input: ContactInput): Promise<void>;
  /** Registra a revogação SÓ se o contato já existir (nunca cria contato). Devolve false se não existe. */
  revokeConsent(email: string, at: string): Promise<boolean>;
  /** Envia o e-mail transacional (template do HubSpot) com as variáveis do relatório. */
  sendReportEmail(input: { email: string; sendId: string; customProperties: Record<string, string> }): Promise<void>;
}

const TIMEOUT_MS = 8000;
/**
 * Fail-closed: o único `sendResult` aceito é um dos dois que a documentação do HubSpot descreve como sucesso/fila
 * (SENT = enviado; QUEUED = na fila, será enviado). Qualquer outro valor (falha documentada, desconhecido ou
 * IDEMPOTENT_*) é tratado como falha: o relatório não é dado como enviado.
 */
const OK_SEND_RESULTS = new Set(['SENT', 'QUEUED']);
/** O envio é assíncrono: PENDING/PROCESSING/COMPLETE são andamentos válidos; CANCELED ou ausente não. */
const OK_SEND_STATUS = new Set(['PENDING', 'PROCESSING', 'COMPLETE']);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(reason: string): never {
  console.error('lead: hubspot resposta inesperada:', reason); // motivo fixo: nunca e-mail, domínio nem corpo
  throw new ToolError('report_failed');
}

/** Upsert em lote: só 200 com status COMPLETE, sem erros e com o único contato nos resultados. */
export function assertUpsertConfirmed(status: number, json: unknown): void {
  if (status !== 200) fail(status === 207 ? 'upsert parcial (207)' : 'upsert status');
  if (!isObject(json)) fail('upsert sem corpo');
  if (json.status !== 'COMPLETE') fail('upsert nao concluido');
  if (Array.isArray(json.errors) ? json.errors.length > 0 : json.errors !== undefined && json.errors !== null) fail('upsert com erros');
  if (typeof json.numErrors === 'number' && json.numErrors > 0) fail('upsert com erros');
  const results = json.results;
  if (!Array.isArray(results) || results.length !== 1) fail('upsert sem resultado');
  const item = results[0];
  if (!isObject(item) || (typeof item.id !== 'string' && typeof item.id !== 'number') || String(item.id) === '') fail('upsert sem id');
}

/** Envio transacional: 200 com statusId e status de andamento; sendResult, se vier, só SENT/QUEUED. */
export function assertSendConfirmed(status: number, json: unknown): void {
  if (status !== 200) fail('envio status');
  if (!isObject(json)) fail('envio sem corpo');
  if (typeof json.statusId !== 'string' || json.statusId === '') fail('envio sem statusId');
  if (typeof json.status !== 'string' || !OK_SEND_STATUS.has(json.status)) fail('envio status ' + String(json.status).slice(0, 20));
  if (json.sendResult !== undefined && json.sendResult !== null) {
    if (typeof json.sendResult !== 'string' || !OK_SEND_RESULTS.has(json.sendResult)) {
      fail('sendResult ' + String(json.sendResult).slice(0, 60));
    }
  }
}


/** Propriedades do CRM que precisam existir no HubSpot ANTES de ligar o recurso (criadas por quem administra a conta). */
export const REQUIRED_CONTACT_PROPERTIES = [
  'ferramenta',
  'dominio_testado',
  'nota',
  'itens_em_alerta',
  'relatorio_consentimento_versao',
  'relatorio_consentimento_em',
  'relatorio_consentimento_acao',
] as const;

export function createHubSpotAdapter(config: ReportConfig, fetchFn: FetchFn): HubSpotAdapter {
  const base = `https://${config.apiHost}`;

  async function call(path: string, method: string, body: unknown): Promise<{ status: number; json: unknown }> {
    let response: Response;
    try {
      response = await fetchFn(`${base}${path}`, {
        method,
        headers: { Authorization: `Bearer ${config.token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(body),
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      // Nunca registra o motivo detalhado (poderia conter URL com e-mail).
      console.error('lead: hubspot sem resposta');
      throw new ToolError('report_failed');
    }
    let json: unknown;
    try {
      json = await response.json();
    } catch {
      json = undefined;
    }
    return { status: response.status, json };
  }

  function check(status: number, allow404 = false): void {
    if (status >= 200 && status < 300) return;
    if (allow404 && status === 404) return;
    console.error('lead: hubspot status', status); // só o número: sem corpo, e-mail nem domínio
    // 401/403 = token ou escopo errado: é configuração, não culpa do visitante.
    throw new ToolError(status === 401 || status === 403 ? 'report_disabled' : 'report_failed');
  }

  return {
    async upsertContact(input) {
      const properties: Record<string, string | number> = {
        email: input.email,
        firstname: input.firstName,
        ferramenta: input.tool,
        dominio_testado: input.target,
        itens_em_alerta: input.alerts.join('; ').slice(0, 1000),
        relatorio_consentimento_versao: input.consent.version,
        relatorio_consentimento_em: input.consent.at,
        relatorio_consentimento_acao: 'concedido',
      };
      if (input.lastName) properties.lastname = input.lastName;
      if (input.company) properties.company = input.company;
      if (input.score !== null) properties.nota = input.score;
      const { status, json } = await call(`/crm/objects/${config.apiVersion}/contacts/batch/upsert`, 'POST', {
        inputs: [{ idProperty: 'email', id: input.email, properties }],
      });
      check(status); // 401/403/5xx etc. com a classificação própria
      assertUpsertConfirmed(status, json);
    },

    async revokeConsent(email, at) {
      const { status } = await call(
        `/crm/objects/${config.apiVersion}/contacts/${encodeURIComponent(email)}?idProperty=email`,
        'PATCH',
        {
          properties: {
            ferramenta: '',
            dominio_testado: '',
            nota: '',
            itens_em_alerta: '',
            relatorio_consentimento_em: at,
            relatorio_consentimento_acao: 'revogado',
          },
        },
      );
      check(status, true);
      if (status !== 200 && status !== 404) fail('revogacao status');
      return status === 200;
    },

    async sendReportEmail(input) {
      const { status, json } = await call(`/marketing/transactional/${config.apiVersion}/single-email/send`, 'POST', {
        emailId: config.emailId,
        message: { to: input.email, sendId: input.sendId },
        contactProperties: {},
        customProperties: input.customProperties,
      });
      check(status);
      assertSendConfirmed(status, json);
    },
  };
}
