import { ServiceId } from './types';

export type PilarSlug = 'ia' | 'infra' | 'dev' | 'ciberseguranca';

export interface PilarServico {
  id: ServiceId;
  nome: string;
  /** Rótulo curto já publicado no site atual (ServicosView). */
  rotulo: string;
}

export interface Pilar {
  slug: PilarSlug;
  titulo: string;
  /** Resumo neutro baseado nos serviços listados; null se não houver texto validado. */
  intro: string | null;
  servicos: PilarServico[];
}

/**
 * Conteúdo dos pilares com nomes de serviços já publicados. Claims de desempenho e
 * qualificação foram removidos até haver evidência aprovada. IA segue como shell de Preview.
 * Business Intelligence, Data Analytics e Dashboards Executivos ainda não têm pilar definido.
 */
export const PILARES: Pilar[] = [
  {
    slug: 'ia',
    titulo: 'Inteligência artificial',
    intro: null,
    servicos: [],
  },
  {
    slug: 'infra',
    titulo: 'Infraestrutura',
    intro:
      'Arquitetura de redes, Routing & Switching e automação de redes (DevNet).',
    servicos: [
      { id: 'arquitetura_redes', nome: 'Arquitetura de Redes', rotulo: 'Arquitetura e topologia de redes' },
      { id: 'routing_switching', nome: 'Routing & Switching', rotulo: 'Configuração de Routing & Switching' },
      { id: 'devnet_automation', nome: 'DevNet e Network Automation', rotulo: 'Automação de redes por APIs' },
    ],
  },
  {
    slug: 'dev',
    titulo: 'Desenvolvimento',
    intro:
      'Sistemas corporativos, APIs e microsserviços, automação de processos (RPA), integrações entre sistemas e ETL/data pipelines.',
    servicos: [
      { id: 'sistemas_corporativos', nome: 'Sistemas Corporativos', rotulo: 'Sistemas corporativos' },
      { id: 'apis_microservicos', nome: 'APIs e Microsserviços', rotulo: 'APIs e microsserviços' },
      { id: 'automacao_rpa', nome: 'Automação de Processos (RPA)', rotulo: 'Automação de processos' },
      { id: 'integracao_sistemas', nome: 'Integrações entre Sistemas', rotulo: 'Integrações entre sistemas' },
      { id: 'etl_pipelines', nome: 'ETL e Data Pipelines', rotulo: 'ETL e data pipelines' },
    ],
  },
  {
    slug: 'ciberseguranca',
    titulo: 'Cibersegurança',
    intro:
      'Pentest, gestão de vulnerabilidades, EDR/XDR, threat hunting e superfície de ataque.',
    servicos: [
      { id: 'pentest', nome: 'Pentest', rotulo: 'Pentest' },
      { id: 'gestao_vulnerabilidades', nome: 'Gestão de Vulnerabilidades', rotulo: 'Gestão de vulnerabilidades' },
      { id: 'edr_xdr', nome: 'EDR/XDR', rotulo: 'EDR/XDR' },
      { id: 'threat_hunting', nome: 'Threat Hunting', rotulo: 'Threat hunting' },
      { id: 'superficie_ataque', nome: 'Superfície de Ataque', rotulo: 'Gestão de superfície de ataque' },
    ],
  },
];

export const pilarPath = (slug: PilarSlug) => `/solucoes/${slug}`;

export function findPilar(slug: string | undefined): Pilar | undefined {
  return PILARES.find((p) => p.slug === slug);
}
