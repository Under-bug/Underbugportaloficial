import { useEffect } from 'react';
import NavLink from '../components/NavLink';

interface CarreiraViewProps {
  navigateTo: (path: string) => void;
}

/**
 * Carreira (V2): estado neutro. Vagas, benefícios, cultura e canal de candidatura
 * só entram aqui depois de confirmados pelo Gustavo.
 */
export default function CarreiraView({ navigateTo }: CarreiraViewProps) {
  useEffect(() => {
    const previousTitle = document.title;
    document.title = 'Carreira | UnderBug';
    return () => {
      document.title = previousTitle;
    };
  }, []);

  return (
    <div className="space-y-16 pb-20 pt-28" id="carreiras-deep-view">
      <section className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 space-y-4" aria-labelledby="carreira-titulo">
        <h1 id="carreira-titulo" className="font-display font-extrabold text-4xl sm:text-5xl text-white tracking-tight">
          Carreira
        </h1>
        <p className="text-lg text-[#9CA3AF] leading-relaxed">
          As informações sobre oportunidades na UnderBug estão em revisão.
        </p>
      </section>

      <section className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8" aria-label="Próximos passos">
        <NavLink
          href="/"
          onNavigate={navigateTo}
          className="inline-block text-center px-8 py-4 rounded-xl border border-brand-border text-white font-display font-semibold hover:border-brand-green transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-green"
        >
          Voltar para a página inicial
        </NavLink>
      </section>
    </div>
  );
}
