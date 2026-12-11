/**
 * Contrato comum das ferramentas gratuitas (/api/tools/domain, /cert, /headers).
 * Segue a "Parte 2 — Contrato da API, erros e relatório por e-mail" da especificação funcional.
 */

export type ToolId = 'domain' | 'cert' | 'headers';
export const TOOL_IDS: readonly ToolId[] = ['domain', 'cert', 'headers'];

export const CHECK_STATUSES = ['ok', 'partial', 'weak', 'fail', 'not_verified', 'info'] as const;
export type CheckStatus = (typeof CHECK_STATUSES)[number];

export const GRADES = ['A', 'B', 'C', 'D', 'E', 'F'] as const;
export type Grade = (typeof GRADES)[number];

export interface ToolCheck {
  id: string;
  label: string;
  status: CheckStatus;
  weight: number;
  /** Valor real encontrado. Nunca texto de exemplo. */
  evidence: string;
  explanation: string;
  fix?: string;
}

export interface ToolCta {
  label: string;
  href: string;
}

/** O que um runner devolve. O pipeline preenche tool, target, checkedAt e cached. */
export interface ToolRunnerOutput {
  /** null quando nada pôde ser verificado: sem nota. */
  score: number | null;
  grade: Grade | null;
  checks: ToolCheck[];
  notVerified: string[];
  cta?: ToolCta;
}

export interface ToolResult extends ToolRunnerOutput {
  tool: ToolId;
  target: string;
  /** ISO 8601, UTC. Em resultado vindo do cache, é o momento da verificação original. */
  checkedAt: string;
  cached: boolean;
}

export type ToolErrorCode =
  | 'method_not_allowed'
  | 'unknown_tool'
  | 'not_implemented'
  | 'invalid_body'
  | 'invalid_target'
  | 'captcha_required'
  | 'captcha_failed'
  | 'captcha_unavailable'
  | 'domain_not_found'
  | 'private_target'
  | 'blocked_destination'
  | 'dns_unavailable'
  | 'target_timeout'
  | 'target_unreachable'
  | 'rate_limited_ip'
  | 'rate_limited_domain'
  | 'service_unavailable'
  | 'invalid_result'
  | 'internal_error'
  // Relatório por e-mail (server-lib/lead)
  | 'report_disabled'
  | 'invalid_lead'
  | 'consent_required'
  | 'notice_outdated'
  | 'result_expired'
  | 'rate_limited_report'
  | 'report_failed'
  | 'invalid_token';

export interface ToolErrorBody {
  error: {
    code: ToolErrorCode;
    message: string;
    retryAfterSeconds?: number;
  };
}

/** Status HTTP e mensagem ao visitante (pt-BR) de cada erro. As quatro primeiras linhas vêm da especificação. */
export const ERROR_CATALOG: Record<ToolErrorCode, { status: number; message: string }> = {
  invalid_target: { status: 400, message: 'Digite um domínio público, como suaempresa.com.br.' },
  domain_not_found: {
    status: 404,
    message: 'Não encontramos esse domínio no DNS. Confira se está escrito certo.',
  },
  private_target: {
    status: 422,
    message: 'Esse domínio aponta para uma rede interna e não pode ser testado daqui.',
  },
  target_timeout: {
    status: 504,
    message: 'O site não respondeu em 5 segundos. Ele pode estar fora do ar ou bloqueando testes.',
  },
  rate_limited_ip: {
    status: 429,
    message: 'Você fez muitos testes em pouco tempo. Tente novamente em instantes.',
  },
  rate_limited_domain: {
    status: 429,
    message: 'Esse domínio já foi testado muitas vezes na última hora. Tente novamente mais tarde.',
  },
  method_not_allowed: { status: 405, message: 'Use o método POST.' },
  unknown_tool: { status: 404, message: 'Ferramenta não encontrada.' },
  not_implemented: { status: 501, message: 'Esta verificação ainda não está disponível.' },
  invalid_body: { status: 400, message: 'Requisição inválida.' },
  captcha_required: { status: 400, message: 'Confirme que você não é um robô e tente de novo.' },
  captcha_failed: {
    status: 403,
    message: 'Não foi possível validar a verificação anti-robô. Tente novamente.',
  },
  captcha_unavailable: {
    status: 503,
    message: 'A verificação anti-robô não está disponível agora. Tente novamente mais tarde.',
  },
  blocked_destination: {
    status: 422,
    message: 'O site redireciona para um destino que não pode ser testado daqui.',
  },
  dns_unavailable: {
    status: 502,
    message: 'Não foi possível consultar o DNS agora. Tente novamente em instantes.',
  },
  target_unreachable: {
    status: 502,
    message: 'Não conseguimos conectar ao site. Ele pode estar fora do ar ou bloqueando testes.',
  },
  service_unavailable: {
    status: 503,
    message: 'O serviço de verificação não está disponível agora. Tente novamente mais tarde.',
  },
  invalid_result: { status: 502, message: 'Não foi possível concluir a verificação.' },
  internal_error: { status: 500, message: 'Erro interno. Tente novamente em instantes.' },
  report_disabled: { status: 503, message: 'O envio do relatório por e-mail não está disponível no momento.' },
  invalid_lead: { status: 400, message: 'Confira o nome e o e-mail informados e tente de novo.' },
  consent_required: { status: 400, message: 'Para receber o relatório por e-mail, é preciso marcar a autorização.' },
  notice_outdated: { status: 409, message: 'O aviso de privacidade foi atualizado. Recarregue a página e tente de novo.' },
  result_expired: { status: 409, message: 'O resultado deste teste expirou. Refaça o teste e peça o relatório em seguida.' },
  rate_limited_report: {
    status: 429,
    message: 'Você pediu relatórios demais em pouco tempo. Tente novamente mais tarde.',
  },
  invalid_token: { status: 400, message: 'Este link de revogação é inválido, expirou ou já foi usado.' },
  report_failed: { status: 502, message: 'Não conseguimos enviar o relatório agora. Tente novamente mais tarde.' },
};

export class ToolError extends Error {
  readonly code: ToolErrorCode;
  readonly retryAfterSeconds?: number;

  constructor(code: ToolErrorCode, retryAfterSeconds?: number) {
    super(ERROR_CATALOG[code].message);
    this.name = 'ToolError';
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** Content-Type do fluxo de eventos (um JSON por linha). Pedido pelo cliente com `Accept: application/x-ndjson`. */
export const TOOL_STREAM_CONTENT_TYPE = 'application/x-ndjson';

/**
 * Eventos do fluxo ao vivo. `start` abre o fluxo quando a verificação realmente começa; `check` sai quando uma
 * verificação termina no servidor; o fluxo fecha com `result` (o mesmo ToolResult do endpoint JSON) ou `error`.
 * Erros anteriores ao início (alvo inválido, limite, Turnstile, DNS) continuam como resposta HTTP JSON normal.
 */
export type ToolStreamEvent =
  | { type: 'start'; tool: ToolId; target: string }
  | { type: 'check'; check: ToolCheck }
  | { type: 'result'; result: ToolResult }
  | { type: 'error'; status: number; error: ToolErrorBody['error'] };
