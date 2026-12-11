/**
 * Configuração do relatório por e-mail. DESLIGADO por padrão e fail-closed: só habilita com `REPORT_EMAIL_ENABLED=true`
 * E todas as variáveis abaixo preenchidas E um aviso aprovado em `src/config/report-notice.ts` (mesma fonte que a tela usa). Nada aqui é um valor real: tudo vem do ambiente (nunca versionar).
 */

import { REPORT_NOTICE, type ReportNotice } from '../../src/config/report-notice.js';

export interface ReportConfig {
  /** Token de app privado do HubSpot (Authorization: Bearer). */
  token: string;
  /** ID do e-mail transacional (template) criado no HubSpot. */
  emailId: number;
  /** Origem pública do site (https, sem caminho): usada no link de "refazer". Nunca vem do cabeçalho Host. */
  siteUrl: string;
  /** Segredo (>= 32 caracteres) que assina os links de revogação enviados no e-mail do relatório. */
  tokenSecret: string;
  /** Versão do aviso aprovado (vem de src/config/report-notice.ts, nunca do ambiente); o cliente envia a versão que o visitante viu. */
  noticeVersion: string;
  /** Host da API do HubSpot (lista fechada). */
  apiHost: 'api.hubapi.com' | 'api-eu1.hubapi.com';
  /** Versão da API (ex.: 2026-09). */
  apiVersion: string;
}

export const REPORT_ENV_VARS = [
  'REPORT_EMAIL_ENABLED',
  'HUBSPOT_ACCESS_TOKEN',
  'HUBSPOT_REPORT_EMAIL_ID',
  'REPORT_SITE_URL',
  'REPORT_TOKEN_SECRET',
] as const;

const HOSTS = ['api.hubapi.com', 'api-eu1.hubapi.com'] as const;

function hasApprovedNotice(notice: ReportNotice | null): notice is ReportNotice {
  return (
    !!notice &&
    typeof notice.version === 'string' &&
    notice.version.trim().length > 0 &&
    typeof notice.checkboxLabel === 'string' &&
    notice.checkboxLabel.trim().length > 0 &&
    typeof notice.summary === 'string' &&
    notice.summary.trim().length > 0 &&
    Array.isArray(notice.layers) &&
    notice.layers.length > 0
  );
}

/** Devolve a configuração ou null (recurso desligado/incompleto). Nunca lança e nunca inclui segredos em mensagens. */
export function readReportConfig(env: NodeJS.ProcessEnv, notice: ReportNotice | null = REPORT_NOTICE): ReportConfig | null {
  if (env.REPORT_EMAIL_ENABLED !== 'true') return null;
  // Sem aviso aprovado e completo no código, o servidor também fica desligado: nenhum cliente consegue "consentir" sozinho.
  if (!hasApprovedNotice(notice)) return null;
  const token = env.HUBSPOT_ACCESS_TOKEN?.trim();
  const emailId = Number(env.HUBSPOT_REPORT_EMAIL_ID);
  const noticeVersion = notice.version.trim();
  const tokenSecret = env.REPORT_TOKEN_SECRET?.trim();
  if (!tokenSecret || tokenSecret.length < 32) return null;
  if (!token || !Number.isSafeInteger(emailId) || emailId <= 0 || !noticeVersion || noticeVersion.length > 40) return null;

  let siteUrl: string;
  try {
    const url = new URL(env.REPORT_SITE_URL ?? '');
    if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null;
    siteUrl = url.origin;
  } catch {
    return null;
  }

  const host = (env.HUBSPOT_API_HOST?.trim() || 'api.hubapi.com') as ReportConfig['apiHost'];
  if (!(HOSTS as readonly string[]).includes(host)) return null;
  const apiVersion = env.HUBSPOT_API_VERSION?.trim() || '2026-09';
  if (!/^\d{4}-\d{2}$/.test(apiVersion)) return null;

  return { token, emailId, siteUrl, noticeVersion, tokenSecret, apiHost: host, apiVersion };
}
