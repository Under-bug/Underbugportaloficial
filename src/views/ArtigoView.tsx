import { useEffect } from 'react';
import NavLink from '../components/NavLink';
import { Artigo, formatarData } from '../blog';

interface ArtigoViewProps {
  artigo: Artigo;
  navigateTo: (path: string) => void;
}

/** Página de um artigo (/blog/:slug). Só é renderizada para slugs que existem em ARTIGOS. */
export default function ArtigoView({ artigo, navigateTo }: ArtigoViewProps) {
  useEffect(() => {
    const previousTitle = document.title;
    document.title = `${artigo.titulo} | UnderBug`;
    return () => {
      document.title = previousTitle;
    };
  }, [artigo.titulo]);

  return (
    <article className="max-w-3xl mx-auto px-4 sm:px-6 lg:px-8 pb-20 pt-28 space-y-8" aria-labelledby="artigo-titulo">
      <NavLink
        href="/blog"
        onNavigate={navigateTo}
        className="text-sm text-gray-400 hover:text-brand-green transition-colors rounded-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-green"
      >
        ← Todos os artigos
      </NavLink>
      <header className="space-y-3">
        <h1 id="artigo-titulo" className="font-display font-extrabold text-4xl text-white tracking-tight">
          {artigo.titulo}
        </h1>
        <p className="text-sm text-gray-400">
          {artigo.autor} · <time dateTime={artigo.publicadoEm}>{formatarData(artigo.publicadoEm)}</time>
        </p>
      </header>
      <div className="space-y-5 text-lg text-[#9CA3AF] leading-relaxed">
        {artigo.paragrafos.map((paragrafo, i) => (
          <p key={i}>{paragrafo}</p>
        ))}
      </div>
    </article>
  );
}
