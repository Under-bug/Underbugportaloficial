import { useEffect } from 'react';
import NavLink from '../components/NavLink';
import { ARTIGOS, artigoPath, formatarData } from '../blog';

interface ConteudoViewProps {
  navigateTo: (path: string) => void;
}

/** Índice do blog (/blog). Mostra um estado vazio explícito enquanto não houver artigos validados. */
export default function ConteudoView({ navigateTo }: ConteudoViewProps) {
  useEffect(() => {
    const previousTitle = document.title;
    document.title = 'Blog | UnderBug';
    return () => {
      document.title = previousTitle;
    };
  }, []);

  return (
    <div className="space-y-16 pb-20 pt-28" id="conteudo-technical-view">
      <section className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 space-y-4" aria-labelledby="blog-titulo">
        <h1 id="blog-titulo" className="font-display font-extrabold text-4xl sm:text-5xl text-white tracking-tight">
          Blog
        </h1>
      </section>

      <section className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8" aria-label="Artigos">
        {ARTIGOS.length === 0 ? (
          <div className="rounded-2xl border border-brand-border bg-brand-card px-6 py-16 text-center space-y-6">
            <p className="text-lg text-[#9CA3AF]">O conteúdo do blog da V2 está em revisão.</p>
            <NavLink
              href="/"
              onNavigate={navigateTo}
              className="inline-block px-6 py-3 rounded-lg border border-brand-border text-white font-semibold hover:border-brand-green transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-green"
            >
              Voltar para a página inicial
            </NavLink>
          </div>
        ) : (
          <ul className="grid grid-cols-1 md:grid-cols-2 gap-6">
            {ARTIGOS.map((artigo) => (
              <li key={artigo.slug}>
                <NavLink
                  href={artigoPath(artigo.slug)}
                  onNavigate={navigateTo}
                  className="hover-lift block h-full rounded-2xl border border-brand-border bg-brand-card p-6 space-y-3 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-green"
                >
                  <h2 className="font-display font-bold text-xl text-white">{artigo.titulo}</h2>
                  <p className="text-base text-[#9CA3AF]">{artigo.resumo}</p>
                  <p className="text-sm text-gray-400">
                    {artigo.autor} · <time dateTime={artigo.publicadoEm}>{formatarData(artigo.publicadoEm)}</time>
                  </p>
                </NavLink>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
