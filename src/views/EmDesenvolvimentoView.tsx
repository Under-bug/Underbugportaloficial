import { useEffect } from 'react';
import { ViewName } from '../types';

interface EmDesenvolvimentoViewProps {
  /** Caminho atual, mostrado só para quem desenvolve. */
  path: string;
  onNavigate: (view: ViewName) => void;
}

/**
 * Shell explícito de desenvolvimento para telas da V2 ainda não implementadas.
 * Não tem conteúdo comercial. Em produção (underbug.com.br) o App mostra a 404 no lugar.
 */
export default function EmDesenvolvimentoView({ path, onNavigate }: EmDesenvolvimentoViewProps) {
  useEffect(() => {
    const robots = document.createElement('meta');
    robots.name = 'robots';
    robots.content = 'noindex';
    document.head.appendChild(robots);
    return () => robots.remove();
  }, []);

  return (
    <section className="max-w-3xl mx-auto px-6 py-32 text-center" aria-labelledby="dev-shell-titulo">
      <p className="font-mono text-xs text-brand-green mb-4">PREVIEW · EM DESENVOLVIMENTO</p>
      <h1 id="dev-shell-titulo" className="font-display font-extrabold text-4xl text-white mb-4">
        Página ainda não implementada
      </h1>
      <p className="text-[#9CA3AF] text-lg mb-2">
        Esta rota existe na V2, mas o conteúdo ainda está em construção.
      </p>
      <p className="font-mono text-xs text-[#9CA3AF] mb-8">{path}</p>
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
