import type { CheckStatus, ToolCheck, ToolId, ToolResult } from '../tools/types.js';

const TOOL_NAMES: Record<ToolId, string> = {
  domain: 'Domínio e e-mail',
  headers: 'Cabeçalhos de segurança',
  cert: 'Certificado HTTPS',
};

const STATUS_NAMES: Record<CheckStatus, string> = {
  ok: 'OK',
  partial: 'Parcial',
  weak: 'Fraco',
  fail: 'Falha',
  not_verified: 'Não verificado',
  info: 'Informativo',
};

const ALERT_STATUSES: readonly CheckStatus[] = ['fail', 'weak', 'partial'];
const MAX_EVIDENCE = 300;
const MAX_ALERTS = 20;

export function toolName(tool: ToolId): string {
  return TOOL_NAMES[tool];
}

export function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** Evidência no relatório: uma linha, sem caracteres de controle e com tamanho limitado (sem despejar o valor bruto inteiro). */
export function shortEvidence(value: string): string {
  // eslint-disable-next-line no-control-regex
  const flat = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return flat.length > MAX_EVIDENCE ? `${flat.slice(0, MAX_EVIDENCE - 1)}…` : flat;
}

export function alertLabels(checks: readonly ToolCheck[]): string[] {
  return checks.filter((check) => ALERT_STATUSES.includes(check.status)).slice(0, MAX_ALERTS).map((check) => check.label);
}

function formatDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'short' })} (horário de Brasília)`;
}

export interface ReportContent {
  /** Variáveis do e-mail (todas texto). Só o necessário para montar o relatório. */
  customProperties: Record<string, string>;
  /** Dados mínimos para o contato no CRM. */
  crm: { tool: ToolId; target: string; score: number | null; alerts: string[] };
}

export function redoLink(siteUrl: string, tool: ToolId, target: string): string {
  return `${siteUrl}/ferramentas-gratis?ferramenta=${tool}&dominio=${encodeURIComponent(target)}`;
}

/** Monta o relatório completo (todas as verificações, evidência curta, explicação e correção) a partir do resultado já verificado. */
export function buildReport(result: ToolResult, name: string, siteUrl: string, revokeToken: string): ReportContent {
  const grade = result.score !== null && result.grade ? `${result.score}/100 (conceito ${result.grade})` : 'Sem nota (nada pôde ser verificado)';
  const alerts = alertLabels(result.checks);
  const link = redoLink(siteUrl, result.tool, result.target);

  const textParts: string[] = [];
  const htmlParts: string[] = [];
  for (const check of result.checks) {
    const evidence = shortEvidence(check.evidence);
    textParts.push(
      [
        `[${STATUS_NAMES[check.status]}] ${check.label}`,
        evidence ? `Encontrado: ${evidence}` : '',
        check.explanation,
        check.fix ? `Como corrigir: ${check.fix}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
    );
    htmlParts.push(
      `<li><strong>[${escapeHtml(STATUS_NAMES[check.status])}] ${escapeHtml(check.label)}</strong>` +
        (evidence ? `<br>Encontrado: <code>${escapeHtml(evidence)}</code>` : '') +
        `<br>${escapeHtml(check.explanation)}` +
        (check.fix ? `<br><em>Como corrigir:</em> ${escapeHtml(check.fix)}` : '') +
        '</li>',
    );
  }

  return {
    customProperties: {
      nome: name,
      ferramenta: TOOL_NAMES[result.tool],
      dominio: result.target,
      nota: grade,
      verificado_em: formatDate(result.checkedAt),
      itens_em_alerta: alerts.join('; ') || 'Nenhum',
      relatorio_texto: textParts.join('\n\n'),
      relatorio_html: `<ol>${htmlParts.join('')}</ol>`,
      link_refazer: link,
      link_revogar: `${siteUrl}/ferramentas-gratis#revogar=${revokeToken}`,
    },
    crm: { tool: result.tool, target: result.target, score: result.score, alerts },
  };
}
