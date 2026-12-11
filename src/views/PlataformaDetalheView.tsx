import { useEffect } from 'react';
import NavLink from '../components/NavLink';
import { Plataforma } from '../plataformas';

interface PlataformaDetalheViewProps {
  plataforma: Plataforma;
  navigateTo: (path: string) => void;
}

/** Página de uma plataforma: só nome, subtítulo e descrição já publicados, mais o CTA de contato. */
export default function PlataformaDetalheView({ plataforma, navigateTo }: PlataformaDetalheViewProps) {
  useEffect(() => {
    const previousTitle = document.title;
    document.title = `${plataforma.nome} | UnderBug`;
    return () => {
      document.title = previousTitle;
    };
  }, [plataforma.nome]);

  return (
    <div className="space-y-16 pb-20 pt-28">
      <section className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 space-y-4" aria-labelledby="plataforma-titulo">
        <NavLink
          href="/plataformas"
          onNavigate={navigateTo}
          className="text-sm text-gray-400 hover:text-brand-green transition-colors rounded-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-green"
        >
          ← Todas as plataformas
        </NavLink>
        <h1 id="plataforma-titulo" className="font-display font-extrabold text-4xl sm:text-5xl text-white tracking-tight">
          {plataforma.nome}
        </h1>
        <p className="text-lg font-medium text-brand-green">{plataforma.subtitulo}</p>
        <p className="text-lg text-[#9CA3AF] leading-relaxed">{plataforma.descricao}</p>
      </section>

      <section className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 space-y-6" aria-labelledby="plataforma-contato">
        <h2 id="plataforma-contato" className="font-display font-extrabold text-2xl text-white">
          Quer saber mais?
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
