export interface Artigo {
  /** Usado na URL: /blog/:slug (minúsculas, números e hífens). */
  slug: string;
  titulo: string;
  resumo: string;
  /** Data de publicação em ISO (AAAA-MM-DD). */
  publicadoEm: string;
  autor: string;
  paragrafos: string[];
}

/**
 * Artigos publicados no blog. Está vazio de propósito: só entra artigo com autoria, data e
 * afirmações validadas (os textos do site anterior não foram migrados).
 */
export const ARTIGOS: Artigo[] = [];

export const artigoPath = (slug: string) => `/blog/${slug}`;

export function findArtigo(slug: string | undefined): Artigo | undefined {
  return ARTIGOS.find((a) => a.slug === slug);
}

export function formatarData(iso: string): string {
  const data = new Date(`${iso}T12:00:00`);
  return Number.isNaN(data.getTime())
    ? iso
    : data.toLocaleDateString('pt-BR', { day: 'numeric', month: 'long', year: 'numeric' });
}
