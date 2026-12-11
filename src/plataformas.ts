import { PlatformId } from './types';

export interface Plataforma {
  id: PlatformId;
  nome: string;
  /** Descrição neutra enquanto funcionalidades e escopo aguardam validação. */
  subtitulo: string;
  descricao: string;
}

/** As descrições específicas ficam suspensas até validação técnica e de escopo. */
export const PLATAFORMAS: Plataforma[] = [
  {
    id: 'secmaturity',
    nome: 'SecMaturity',
    subtitulo: 'Informações em revisão',
    descricao:
      'A descrição desta plataforma aguarda validação de funcionalidades e escopo de uso.',
  },
  {
    id: 'explainer',
    nome: 'Cyber Explainer',
    subtitulo: 'Informações em revisão',
    descricao:
      'A descrição desta plataforma aguarda validação de funcionalidades e escopo de uso.',
  },
  {
    id: 'recondark',
    nome: 'Recondark',
    subtitulo: 'Informações em revisão',
    descricao:
      'A descrição desta plataforma aguarda validação de funcionalidades, fontes de dados e base legal.',
  },
  {
    id: 'vulnscan',
    nome: 'VulnScan360',
    subtitulo: 'Informações em revisão',
    descricao:
      'A descrição desta plataforma aguarda validação de funcionalidades e do escopo autorizado.',
  },
];

export const plataformaPath = (id: PlatformId) => `/plataformas/${id}`;

export function findPlataforma(id: string | undefined): Plataforma | undefined {
  return PLATAFORMAS.find((p) => p.id === id);
}
