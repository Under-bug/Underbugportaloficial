/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Site key pública do Cloudflare Turnstile. Vazia ou ausente = widget desligado. */
  readonly VITE_TURNSTILE_SITE_KEY?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
