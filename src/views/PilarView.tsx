import { useEffect } from 'react';
import { ArrowRight } from 'lucide-react';
import NavLink from '../components/NavLink';
import { Pilar } from '../solucoes';

interface PilarViewProps {
  pilar: Pilar;
  navigateTo: (path: string) => void;
}

/** Página de um pilar de soluções (modelo para os demais). */
export default function PilarView({ pilar, navigateTo }: PilarViewProps) {
  useEffect(() => {
    const previousTitle = document.title;
    document.title = `${pilar.titulo} | UnderBug`;
    return () => {
      document.title = previousTitle;
    };
  }, [pilar.titulo]);

  return (
    <div className="space-y-16 pb-20 pt-28">
      <section className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 space-y-4" aria-labelledby="pilar-titulo">
        <NavLink
          href="/solucoes"
          onNavigate={navigateTo}
          className="text-sm text-gray-400 hover:text-brand-green transition-colors rounded-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-green"
        >
          ← Todas as soluções
        </NavLink>
        <h1 id="pilar-titulo" className="font-display font-extrabold text-4xl sm:text-5xl text-white tracking-tight">
          {pilar.titulo}
        </h1>
        {pilar.intro && <p className="text-lg text-[#9CA3AF] max-w-3xl leading-relaxed">{pilar.intro}</p>}
      </section>

      <section className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 space-y-6" aria-labelledby="pilar-servicos">
        <h2 id="pilar-servicos" className="font-display font-extrabold text-2xl text-white">
          Serviços
        </h2>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
          {pilar.servicos.map((servico) => (
            <NavLink
              key={servico.id}
              href={`/servicos/${servico.id}`}
              onNavigate={navigateTo}
              className="hover-lift block rounded-2xl border border-brand-border bg-brand-card p-6 space-y-3 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-green"
            >
              <h3 className="font-display font-bold text-xl text-white">{servico.nome}</h3>
              <p className="text-base text-[#9CA3AF]">{servico.rotulo}</p>
              <span className="inline-flex items-center gap-2 text-sm font-semibold text-brand-green">
                Ver detalhes <ArrowRight className="w-4 h-4" aria-hidden="true" />
              </span>
            </NavLink>
          ))}
        </div>
      </section>

      <section className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8 text-center space-y-6" aria-labelledby="pilar-contato">
        <h2 id="pilar-contato" className="font-display font-extrabold text-3xl text-white tracking-tight">
          Fale com um especialista
        </h2>
        <p className="text-lg text-[#9CA3AF] max-w-2xl mx-auto">
          Diga qual é o gargalo da sua operação e fale com a equipe técnica pelo formulário de contato.
        </p>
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
