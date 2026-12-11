/**
 * Aviso e texto de consentimento do relatório por e-mail.
 *
 * ESTE ARQUIVO NÃO CONTÉM TEXTO LEGAL DE PROPÓSITO. Enquanto `REPORT_NOTICE` for null, o recurso fica desligado na tela
 * (nem o botão de pedir relatório aparece), mesmo com VITE_REPORT_EMAIL_ENABLED=true.
 *
 * Para ligar: o jurídico fornece o texto aprovado (finalidade, dados enviados ao HubSpot e ao e-mail, retenção,
 * como revogar, operadores/transferências) e este objeto é preenchido num PR próprio, com uma nova `version`.
 * O servidor lê ESTE mesmo arquivo: sem aviso completo aqui ele responde 503, e só aceita pedidos com a versão igual à `version` daqui.
 */

export interface ReportNoticeLayer {
  title: string;
  body: string;
}

export interface ReportNotice {
  /** Identifica a versão exibida; é gravada junto com o consentimento. Máx. 40 caracteres. */
  version: string;
  /** Texto do checkbox (ação específica: pedir ESTE relatório). Opcional, sempre desmarcado. */
  checkboxLabel: string;
  /** 1ª camada: resumo curto, sempre visível ao lado do checkbox. */
  summary: string;
  /** Camadas seguintes: detalhes que o visitante abre se quiser. */
  layers: ReportNoticeLayer[];
}

export const REPORT_NOTICE: ReportNotice | null = null;

const filled = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

/**
 * Validação ÚNICA do aviso, usada pela tela e pelo servidor (nenhum dos dois decide sozinho o que é "aprovado"):
 * versão sem espaços nas pontas (1 a 40 caracteres), texto do checkbox, resumo e pelo menos uma camada,
 * cada camada com título e corpo preenchidos.
 */
export function isCompleteNotice(notice: unknown): notice is ReportNotice {
  if (typeof notice !== 'object' || notice === null) return false;
  const n = notice as Partial<ReportNotice>;
  return (
    filled(n.version) &&
    n.version === n.version.trim() &&
    n.version.length <= 40 &&
    filled(n.checkboxLabel) &&
    filled(n.summary) &&
    Array.isArray(n.layers) &&
    n.layers.length > 0 &&
    n.layers.every((layer) => typeof layer === 'object' && layer !== null && filled(layer.title) && filled(layer.body))
  );
}
