import { useEffect } from 'react';
import { ViewName } from '../types';

interface NaoEncontradoViewProps {
  onNavigate: (view: ViewName) => void;
}

export default function NaoEncontradoView({ onNavigate }: NaoEncontradoViewProps) {
  useEffect(() => {
    const previousTitle = document.title;
    document.title = 'Página não encontrada | UnderBug';
    const robots = document.createElement('meta');
    robots.name = 'robots';
    robots.content = 'noindex';
    document.head.appendChild(robots);
    return () => {
      document.title = previousTitle;
      robots.remove();
    };
  }, []);

  return (
    <section className="max-w-3xl mx-auto px-6 py-32 text-center" aria-labelledby="erro-404-titulo">
      <p className="font-mono text-xs text-brand-alert mb-4">ERRO 404</p>
      <h1 id="erro-404-titulo" className="font-display font-extrabold text-4xl md:text-5xl text-white mb-4">
        Página não encontrada
      </h1>
      <p className="text-[#9CA3AF] text-lg mb-8">
        O endereço que você abriu não existe ou foi movido.
      </p>
      <button
        type="button"
        onClick={() => onNavigate('home')}
        className="px-6 py-3 rounded-lg bg-brand-green text-brand-bg font-semibold"
      >
        Voltar para a página inicial
      </button>
    </section>
  );
}
