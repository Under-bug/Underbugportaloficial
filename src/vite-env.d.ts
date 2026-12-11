/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Site key pública do Cloudflare Turnstile. Vazia ou ausente = widget desligado. */
  readonly VITE_TURNSTILE_SITE_KEY?: string;
  /** Liga o botão de relatório por e-mail na tela (exatamente "true"). Exige também aviso aprovado em src/config/report-notice.ts. */
  readonly VITE_REPORT_EMAIL_ENABLED?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
