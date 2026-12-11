import { useEffect } from 'react';
import { ViewName } from '../types';

export const ERROR_CODES = [400, 401, 403, 404, 429, 500, 502, 503, 504] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

interface ErrorCopy {
  titulo: string;
  mensagem: string;
  /** Mostra "Tentar novamente" (recarrega a página) em erros que podem ser passageiros. */
  retry?: boolean;
}

/** Textos genéricos: não afirmam causa, prazo, ticket nem canal de suporte. */
const COPY: Record<ErrorCode, ErrorCopy> = {
  400: { titulo: 'Requisição inválida', mensagem: 'Não foi possível entender o pedido. Volte e tente novamente.' },
  401: { titulo: 'Autenticação necessária', mensagem: 'Este conteúdo exige autenticação, e ela não foi confirmada.' },
  403: { titulo: 'Acesso negado', mensagem: 'Você não tem permissão para acessar este conteúdo.' },
  404: { titulo: 'Página não encontrada', mensagem: 'O endereço que você abriu não existe ou foi movido.' },
  429: { titulo: 'Muitas requisições', mensagem: 'Recebemos pedidos demais em pouco tempo. Tente novamente mais tarde.', retry: true },
  500: { titulo: 'Erro interno do servidor', mensagem: 'Ocorreu um erro inesperado. Tente novamente mais tarde.', retry: true },
  502: { titulo: 'Resposta inválida do servidor', mensagem: 'Um servidor intermediário recebeu uma resposta inválida. Tente novamente mais tarde.', retry: true },
  503: { titulo: 'Serviço indisponível', mensagem: 'O serviço está temporariamente indisponível. Tente novamente mais tarde.', retry: true },
  504: { titulo: 'Tempo de resposta esgotado', mensagem: 'O servidor demorou demais para responder. Tente novamente mais tarde.', retry: true },
};

export function isErrorCode(value: number): value is ErrorCode {
  return (ERROR_CODES as readonly number[]).includes(value);
}

interface ErroViewProps {
  codigo: ErrorCode;
  onNavigate: (view: ViewName) => void;
}

export default function ErroView({ codigo, onNavigate }: ErroViewProps) {
  const { titulo, mensagem, retry } = COPY[codigo];

  useEffect(() => {
    const previousTitle = document.title;
    document.title = `${titulo} | UnderBug`;
    const robots = document.createElement('meta');
    robots.name = 'robots';
    robots.content = 'noindex';
    document.head.appendChild(robots);
    return () => {
      document.title = previousTitle;
      robots.remove();
    };
  }, [titulo]);

  return (
    <section className="max-w-3xl mx-auto px-6 py-32 text-center" aria-labelledby="erro-titulo">
      <p className="font-mono text-xs text-brand-alert mb-4">ERRO {codigo}</p>
      <h1 id="erro-titulo" className="font-display font-extrabold text-4xl md:text-5xl text-white mb-4">
        {titulo}
      </h1>
      <p className="text-[#9CA3AF] text-lg mb-8">{mensagem}</p>
      <div className="flex flex-col sm:flex-row gap-3 justify-center">
        <button
          type="button"
          onClick={() => onNavigate('home')}
          className="px-6 py-3 rounded-lg bg-brand-green text-brand-bg font-semibold focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
        >
          Voltar para a página inicial
        </button>
        {retry && (
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="px-6 py-3 rounded-lg border border-brand-border text-white font-semibold hover:border-brand-green transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-green"
          >
            Tentar novamente
          </button>
        )}
      </div>
    </section>
  );
}
