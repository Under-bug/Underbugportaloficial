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
  /** Texto de apresentação já publicado; `null` quando ainda não existe. */
  intro: string | null;
  servicos: PilarServico[];
}

/**
 * Conteúdo dos pilares da V2, montado só com textos e nomes já publicados no site atual.
 * IA ainda não tem conteúdo publicado e permanece como shell de Preview.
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
      'Desenho de topologias de rede residuais de alta performance, configuração de redundâncias de caminhos (BGP/OSPF), segurança lógica de portas e gerência DevNet.',
    servicos: [
      { id: 'arquitetura_redes', nome: 'Arquitetura de Redes', rotulo: 'Concepção de Topologia Resiliente' },
      { id: 'routing_switching', nome: 'Routing & Switching', rotulo: 'Ativação e Hardening de Ativos' },
      { id: 'devnet_automation', nome: 'DevNet e Network Automation', rotulo: 'Redes Programáveis via APIs' },
    ],
  },
  {
    slug: 'dev',
    titulo: 'Desenvolvimento',
    intro:
      'Projetamos e construímos ecossistemas robustos back-end, APIs complexas, pipelines escaláveis de ETL/dados e sistemas inteligentes de automação de processos (RPA).',
    servicos: [
      { id: 'sistemas_corporativos', nome: 'Sistemas Corporativos', rotulo: 'Aplicações Robustas Escaláveis' },
      { id: 'apis_microservicos', nome: 'APIs e Microsserviços', rotulo: 'Desacoplamento de Alta Performance' },
      { id: 'automacao_rpa', nome: 'Automação de Processos (RPA)', rotulo: 'Eficiência de Negócios e Operação' },
      { id: 'integracao_sistemas', nome: 'Integrações entre Sistemas', rotulo: 'Sincronização Unificada Bilateral' },
      { id: 'etl_pipelines', nome: 'ETL e Data Pipelines', rotulo: 'Engenharia de Dados e Limpeza' },
    ],
  },
  {
    slug: 'ciberseguranca',
    titulo: 'Cibersegurança',
    intro:
      'Invasão controlada ética (Pentest) sênior de infraestruturas, varreduras lógicas de vulnerabilidades de superfície e contenção inteligente de incidentes via EDR/XDR.',
    servicos: [
      { id: 'pentest', nome: 'Pentest', rotulo: 'Simulação de Ataques (GrayBox & BlackBox)' },
      { id: 'gestao_vulnerabilidades', nome: 'Gestão de Vulnerabilidades', rotulo: 'Mapeamento Contínuo de Brechas' },
      { id: 'edr_xdr', nome: 'EDR/XDR', rotulo: 'Monitoria Ativa em Hosts' },
      { id: 'threat_hunting', nome: 'Threat Hunting', rotulo: 'Busca Ativa de Ameaças Ocultas' },
      { id: 'superficie_ataque', nome: 'Superfície de Ataque', rotulo: 'Gerenciamento de Exposição Digital (EASM)' },
    ],
  },
];

export const pilarPath = (slug: PilarSlug) => `/solucoes/${slug}`;

export function findPilar(slug: string | undefined): Pilar | undefined {
  return PILARES.find((p) => p.slug === slug);
}
