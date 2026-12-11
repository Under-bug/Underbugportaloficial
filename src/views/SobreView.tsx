import { useEffect } from 'react';
import NavLink from '../components/NavLink';

interface SobreViewProps {
  navigateTo: (path: string) => void;
}

/**
 * Página Sobre da V2: só uma descrição neutra, derivada das frentes de atuação já publicadas.
 * História, missão, visão, valores, metodologia, equipe e certificações aguardam confirmação do Gustavo.
 */
export default function SobreView({ navigateTo }: SobreViewProps) {
  useEffect(() => {
    const previousTitle = document.title;
    document.title = 'Sobre | UnderBug';
    return () => {
      document.title = previousTitle;
    };
  }, []);

  return (
    <div className="space-y-16 pb-20 pt-28" id="sobre-deep-view">
      <section className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 space-y-4" aria-labelledby="sobre-titulo">
        <h1 id="sobre-titulo" className="font-display font-extrabold text-4xl sm:text-5xl text-white tracking-tight">
          Sobre a UnderBug
        </h1>
        <p className="text-lg text-[#9CA3AF] leading-relaxed">
          A UnderBug atua com infraestrutura, desenvolvimento e cibersegurança.
        </p>
      </section>

      <section className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 flex flex-col sm:flex-row gap-4" aria-label="Próximos passos">
        <NavLink
          href="/solucoes"
          onNavigate={navigateTo}
          className="inline-block text-center px-8 py-4 rounded-xl border border-brand-border text-white font-display font-semibold hover:border-brand-green transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-green"
        >
          Conheça as soluções
        </NavLink>
        <NavLink
          href="/contato"
          onNavigate={navigateTo}
          className="inline-block text-center px-8 py-4 rounded-xl bg-brand-green text-brand-bg font-display font-bold hover:bg-[#46ddab] transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
        >
          Falar com especialista
        </NavLink>
      </section>
    </div>
  );
}
