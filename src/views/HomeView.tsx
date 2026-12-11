import React from 'react';
import { ArrowRight, Brain, Code, Server, Shield } from 'lucide-react';
import NavLink from '../components/NavLink';
import { isProductionHost } from '../router';

interface HomeViewProps {
  navigateTo: (path: string) => void;
}

interface Pilar {
  titulo: string;
  href: string;
  descricao: string;
  icone: React.ReactNode;
}

const iconClass = 'w-6 h-6 text-brand-green';

/**
 * Descrições montadas só com serviços já publicados no site atual.
 * IA ainda não tem texto publicado: fica como pendência do Gustavo.
 */
const PILARES: Pilar[] = [
  {
    titulo: 'Inteligência artificial',
    href: '/solucoes/ia',
    descricao: 'Conteúdo em definição.',
    icone: <Brain className={iconClass} aria-hidden="true" />,
  },
  {
    titulo: 'Infraestrutura',
    href: '/solucoes/infra',
    descricao: 'Arquitetura de redes, routing e switching (BGP/OSPF) e automação de redes (DevNet).',
    icone: <Server className={iconClass} aria-hidden="true" />,
  },
  {
    titulo: 'Desenvolvimento',
    href: '/solucoes/dev',
    descricao: 'Sistemas corporativos, APIs e microsserviços, automação de processos (RPA) e integração entre sistemas.',
    icone: <Code className={iconClass} aria-hidden="true" />,
  },
  {
    titulo: 'Cibersegurança',
    href: '/solucoes/ciberseguranca',
    descricao: 'Pentest, gestão de vulnerabilidades, EDR/XDR, threat hunting e superfície de ataque.',
    icone: <Shield className={iconClass} aria-hidden="true" />,
  },
];

const ctaPrimario =
  'inline-block px-8 py-4 rounded-xl bg-brand-green text-brand-bg font-display font-bold hover:bg-[#46ddab] transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white';
const ctaSecundario =
  'inline-block px-8 py-4 rounded-xl border border-brand-border text-white font-display font-semibold hover:border-brand-green transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-green';

export default function HomeView({ navigateTo }: HomeViewProps) {
  // O bloco do globo é só um espaço reservado: nunca aparece no site de produção.
  const showGlobeSlot = !isProductionHost(window.location.hostname);

  return (
    <div className="space-y-24 pb-20 pt-16">
      <section className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pt-12 md:pt-20 text-center space-y-8" aria-labelledby="home-titulo">
        <div className="space-y-6 max-w-4xl mx-auto">
          <h1 id="home-titulo" className="font-display font-extrabold text-4xl sm:text-5xl lg:text-6xl text-white tracking-tight leading-tight">
            Conectando Cyber, Desenvolvimento, Dados e{' '}
            <span className="text-gradient-cyber-green">Redes Robustas Através de Automações Inteligentes</span>.
          </h1>
          <p className="text-lg text-gray-300 leading-relaxed max-w-2xl mx-auto">
            Conectamos inteligência de dados à infraestrutura aplicando pipelines de ETL, segurança do código desde as etapas iniciais e automações ágeis.
          </p>
        </div>
        <div className="flex flex-col sm:flex-row justify-center items-center gap-4">
          <NavLink href="/contato" onNavigate={navigateTo} className={ctaPrimario}>
            Falar com especialista
          </NavLink>
          <NavLink href="/ferramentas-gratis" onNavigate={navigateTo} className={ctaSecundario}>
            Ferramentas grátis
          </NavLink>
        </div>
      </section>

      {showGlobeSlot && (
        <section className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8" aria-labelledby="home-globo-titulo">
          <div className="rounded-2xl border border-dashed border-brand-border bg-brand-card/40 px-6 py-16 text-center space-y-3">
            <p className="font-mono text-xs text-brand-green">PREVIEW · ESPAÇO RESERVADO</p>
            <h2 id="home-globo-titulo" className="font-display font-extrabold text-2xl text-white">
              Globo de ameaças
            </h2>
            <p className="text-[#9CA3AF]">
              Nenhuma fonte de dados está conectada. Este bloco só ganha conteúdo na fase do globo e não aparece em underbug.com.br.
            </p>
          </div>
        </section>
      )}

      <section className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 space-y-10" aria-labelledby="home-solucoes-titulo">
        <div className="text-center space-y-3">
          <h2 id="home-solucoes-titulo" className="font-display font-extrabold text-3xl text-white tracking-tight">
            Soluções
          </h2>
          <p className="text-lg text-[#9CA3AF] max-w-2xl mx-auto">
            Quatro frentes de atuação. Escolha uma para ver os detalhes.
          </p>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6">
          {PILARES.map((pilar) => (
            <NavLink
              key={pilar.href}
              href={pilar.href}
              onNavigate={navigateTo}
              className="hover-lift block rounded-2xl border border-brand-border bg-brand-card p-6 space-y-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-green"
            >
              {pilar.icone}
              <h3 className="font-display font-bold text-xl text-white">{pilar.titulo}</h3>
              <p className="text-base text-[#9CA3AF] leading-relaxed">{pilar.descricao}</p>
              <span className="inline-flex items-center gap-2 text-sm font-semibold text-brand-green">
                Ver solução <ArrowRight className="w-4 h-4" aria-hidden="true" />
              </span>
            </NavLink>
          ))}
        </div>
      </section>

      <section className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8" aria-labelledby="home-ferramentas-titulo">
        <div className="rounded-2xl border border-brand-border bg-brand-bg-sec p-8 sm:p-12 flex flex-col md:flex-row md:items-center justify-between gap-6">
          <div className="space-y-2">
            <h2 id="home-ferramentas-titulo" className="font-display font-extrabold text-2xl text-white">
              Ferramentas grátis
            </h2>
            <p className="text-lg text-[#9CA3AF]">Ferramentas gratuitas de teste da UnderBug.</p>
          </div>
          <NavLink href="/ferramentas-gratis" onNavigate={navigateTo} className={ctaSecundario + ' shrink-0 text-center'}>
            Ver ferramentas
          </NavLink>
        </div>
      </section>

      <section className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8 text-center space-y-6" aria-labelledby="home-contato-titulo">
        <h2 id="home-contato-titulo" className="font-display font-extrabold text-3xl text-white tracking-tight">
          Fale com um especialista
        </h2>
        <p className="text-lg text-[#9CA3AF] max-w-2xl mx-auto">
          Diga qual é o gargalo da sua operação e fale com a equipe técnica pelo formulário de contato.
        </p>
        <NavLink href="/contato" onNavigate={navigateTo} className={ctaPrimario}>
          Falar com especialista
        </NavLink>
      </section>
    </div>
  );
}
