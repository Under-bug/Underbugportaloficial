import { useEffect } from 'react';
import NavLink from '../components/NavLink';

interface PoliticaViewProps {
  navigateTo: (path: string) => void;
}

/**
 * Política de Privacidade (V2): estado neutro. Pelo parecer jurídico, o texto só será
 * publicado depois que o Gustavo confirmar os fatos e documentos; nada é afirmado aqui.
 */
export default function PoliticaView({ navigateTo }: PoliticaViewProps) {
  useEffect(() => {
    const previousTitle = document.title;
    document.title = 'Política de Privacidade | UnderBug';
    return () => {
      document.title = previousTitle;
    };
  }, []);

  return (
    <div className="space-y-16 pb-20 pt-28" id="politica-view-container">
      <section className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 space-y-4" aria-labelledby="politica-titulo">
        <h1 id="politica-titulo" className="font-display font-extrabold text-4xl sm:text-5xl text-white tracking-tight">
          Política de Privacidade
        </h1>
        <p className="text-lg text-[#9CA3AF] leading-relaxed">
          O conteúdo desta página está em revisão.
        </p>
      </section>

      <section className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 flex flex-col sm:flex-row gap-4" aria-label="Próximos passos">
        <NavLink
          href="/"
          onNavigate={navigateTo}
          className="inline-block text-center px-8 py-4 rounded-xl border border-brand-border text-white font-display font-semibold hover:border-brand-green transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-green"
        >
          Voltar para a página inicial
        </NavLink>
        <NavLink
          href="/contato"
          onNavigate={navigateTo}
          className="inline-block text-center px-8 py-4 rounded-xl border border-brand-border text-white font-display font-semibold hover:border-brand-green transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-green"
        >
          Ir para o contato
        </NavLink>
      </section>
    </div>
  );
}
