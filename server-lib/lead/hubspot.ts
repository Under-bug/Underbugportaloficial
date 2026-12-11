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
/** Resultados de envio que o HubSpot documenta como não enviado. */
const FAILED_SEND_RESULTS = new Set(['INVALID_TO_ADDRESS', 'PREVIOUSLY_BOUNCED', 'PREVIOUS_SPAM', 'PORTAL_SUSPENDED', 'MISSING_TEMPLATE_PROPERTIES']);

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
      const { status } = await call(`/crm/objects/${config.apiVersion}/contacts/batch/upsert`, 'POST', {
        inputs: [{ idProperty: 'email', id: input.email, properties }],
      });
      check(status);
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
      return status !== 404;
    },

    async sendReportEmail(input) {
      const { status, json } = await call(`/marketing/transactional/${config.apiVersion}/single-email/send`, 'POST', {
        emailId: config.emailId,
        message: { to: input.email, sendId: input.sendId },
        contactProperties: {},
        customProperties: input.customProperties,
      });
      check(status);
      const sendResult = (json as { sendResult?: unknown } | undefined)?.sendResult;
      if (typeof sendResult === 'string' && FAILED_SEND_RESULTS.has(sendResult)) {
        console.error('lead: hubspot sendResult', sendResult);
        throw new ToolError('report_failed');
      }
    },
  };
}
