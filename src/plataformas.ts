import { PlatformId } from './types';

export interface Plataforma {
  id: PlatformId;
  nome: string;
  /** Subtítulo e descrição copiados do site atual (PlataformaView). */
  subtitulo: string;
  descricao: string;
}

/** Só nomes e textos já publicados: sem scores, números nem resultados de exemplo. */
export const PLATAFORMAS: Plataforma[] = [
  {
    id: 'secmaturity',
    nome: 'SecMaturity',
    subtitulo: 'Estruture sua governança e score cibernético',
    descricao:
      'Um sistema inteligente que quantifica em tempo de execução a segurança operacional e avalia a conformidade corporativa.',
  },
  {
    id: 'explainer',
    nome: 'Cyber Explainer',
    subtitulo: 'Comunicação executiva de brechas lógicas',
    descricao:
      'Gera contextualização automática de alertas intrincados de rede em texto legível para CFOs, CEOs e decidores de negócio.',
  },
  {
    id: 'recondark',
    nome: 'Recondark',
    subtitulo: 'Varredura passiva de credenciais expostas',
    descricao:
      'Vasculha bancos de dados da Deep Web e fóruns de ransomware de forma automatizada por credenciais da empresa.',
  },
  {
    id: 'vulnscan',
    nome: 'VulnScan360',
    subtitulo: 'Mapeamento instantâneo de vetores expostos',
    descricao:
      'Realiza auditorias automáticas nos principais IPs e domínios do seu ecossistema para mapear portas abertas perigosas.',
  },
];

export const plataformaPath = (id: PlatformId) => `/plataformas/${id}`;

export function findPlataforma(id: string | undefined): Plataforma | undefined {
  return PLATAFORMAS.find((p) => p.id === id);
}
