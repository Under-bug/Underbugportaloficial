import { useEffect } from 'react';
import { ArrowRight } from 'lucide-react';
import NavLink from '../components/NavLink';
import { PILARES, pilarPath } from '../solucoes';

interface SolucoesViewProps {
  navigateTo: (path: string) => void;
}

export default function SolucoesView({ navigateTo }: SolucoesViewProps) {
  useEffect(() => {
    const previousTitle = document.title;
    document.title = 'Soluções | UnderBug';
    return () => {
      document.title = previousTitle;
    };
  }, []);

  return (
    <div className="space-y-16 pb-20 pt-28">
      <section className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 space-y-4" aria-labelledby="solucoes-titulo">
        <h1 id="solucoes-titulo" className="font-display font-extrabold text-4xl sm:text-5xl text-white tracking-tight">
          Soluções
        </h1>
        <p className="text-lg text-[#9CA3AF] max-w-2xl">Quatro frentes de atuação. Escolha uma para ver os detalhes.</p>
      </section>

      <section className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8" aria-label="Pilares">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          {PILARES.map((pilar) => (
            <NavLink
              key={pilar.slug}
              href={pilarPath(pilar.slug)}
              onNavigate={navigateTo}
              className="hover-lift block rounded-2xl border border-brand-border bg-brand-card p-6 space-y-3 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-green"
            >
              <h2 className="font-display font-bold text-2xl text-white">{pilar.titulo}</h2>
              <p className="text-base text-[#9CA3AF] leading-relaxed">{pilar.intro ?? 'Conteúdo em definição.'}</p>
              {pilar.servicos.length > 0 && (
                <p className="text-sm text-gray-400">{pilar.servicos.map((s) => s.nome).join(' · ')}</p>
              )}
              <span className="inline-flex items-center gap-2 text-sm font-semibold text-brand-green">
                Ver solução <ArrowRight className="w-4 h-4" aria-hidden="true" />
              </span>
            </NavLink>
          ))}
        </div>
      </section>

      <section className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8 text-center space-y-6" aria-labelledby="solucoes-contato">
        <h2 id="solucoes-contato" className="font-display font-extrabold text-3xl text-white tracking-tight">
          Fale com um especialista
        </h2>
        <NavLink
          href="/contato"
          onNavigate={navigateTo}
          className="inline-block px-8 py-4 rounded-xl bg-brand-green text-brand-bg font-display font-bold hover:bg-[#46ddab] transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
        >
          Falar com especialista
        </NavLink>
      </section>
    </div>
  );
}
