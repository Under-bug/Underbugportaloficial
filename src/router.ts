import { useCallback, useEffect, useState } from 'react';
import { PlatformId, ServiceId, ViewName } from './types';
import { ErrorCode, isErrorCode } from './views/ErroView';

/**
 * Roteamento por History API, sem dependência externa.
 * A Vercel (rewrite para /index.html) e o server.ts já servem o SPA em qualquer caminho.
 */

export interface Route {
  view: ViewName;
  /** Caminho normalizado (sem barra final), usado como chave de renderização. */
  path: string;
  platformId?: PlatformId;
  serviceId?: ServiceId;
  /** Parâmetro de telas ainda sem implementação (pilar ou slug do artigo). */
  param?: string;
  /** Código HTTP mostrado pelas páginas de erro (/erro/:codigo). */
  errorCode?: ErrorCode;
}

const PLATFORM_IDS: PlatformId[] = ['secmaturity', 'explainer', 'recondark', 'vulnscan'];

const SERVICE_IDS: ServiceId[] = [
  'pentest', 'gestao_vulnerabilidades', 'edr_xdr', 'threat_hunting', 'superficie_ataque',
  'sistemas_corporativos', 'apis_microservicos', 'automacao_rpa', 'integracao_sistemas',
  'devnet_automation', 'bi', 'data_analytics', 'etl_pipelines', 'dashboards_executivos',
  'arquitetura_redes', 'routing_switching',
];

/** Pilares da V2 (PLANO-V2.md). */
export const PILARES = ['ia', 'infra', 'dev', 'ciberseguranca'] as const;

/** Caminho de cada tela sem parâmetro. */
const VIEW_PATHS: Record<ViewName, string> = {
  home: '/',
  ferramentas: '/ferramentas-gratis',
  solucoes: '/solucoes',
  pilar: '/solucoes/ciberseguranca',
  servicos: '/servicos',
  pacotes: '/pacotes',
  'pequenos-negocios': '/pequenos-negocios',
  plataforma: '/plataformas',
  sobre: '/sobre',
  conteudo: '/blog',
  artigo: '/blog',
  contato: '/contato',
  parceiros: '/parceiros',
  carreira: '/carreira',
  politica: '/politica-de-privacidade',
  termos: '/termos-de-uso',
  'nao-encontrado': '/404',
  erro: '/erro/500',
};

/** Telas da V2 que ainda são shell de desenvolvimento. */
export const SHELL_VIEWS: ViewName[] = ['pacotes', 'pequenos-negocios', 'artigo'];

/** Pilares ainda sem conteúdo publicado: continuam como shell de Preview. */
export const SHELL_PILARES: string[] = ['ia'];

const NOT_FOUND: Route = { view: 'nao-encontrado', path: '/404' };

function normalize(pathname: string): string {
  let p = pathname.split(/[?#]/)[0];
  try {
    p = decodeURI(p);
  } catch {
    return '\u0000';
  }
  p = p.replace(/\/{2,}/g, '/');
  if (p.length > 1) p = p.replace(/\/+$/, '');
  return p.toLowerCase() || '/';
}

export function parsePath(pathname: string): Route {
  const path = normalize(pathname);
  const parts = path.split('/').filter(Boolean);

  if (path === '/') return { view: 'home', path };
  if (path === '/404') return NOT_FOUND;

  const [first, second] = parts;

  // Rotas sem parâmetro (as que apontam para o mesmo caminho de outra tela são tratadas abaixo).
  if (parts.length === 1) {
    const entry = (Object.keys(VIEW_PATHS) as ViewName[]).find(
      (v) => v !== 'pilar' && v !== 'artigo' && v !== 'nao-encontrado' && v !== 'erro' && VIEW_PATHS[v] === path,
    );
    if (entry) return { view: entry, path };
  }

  if (first === 'erro' && parts.length === 2 && /^\d{3}$/.test(second)) {
    const code = Number(second);
    if (code === 404) return NOT_FOUND;
    return isErrorCode(code) ? { view: 'erro', path, errorCode: code } : NOT_FOUND;
  }

  if (first === 'solucoes') {
    if (parts.length === 2 && (PILARES as readonly string[]).includes(second)) {
      return { view: 'pilar', path, param: second };
    }
    return NOT_FOUND;
  }

  if (first === 'servicos' && parts.length === 2) {
    return SERVICE_IDS.includes(second as ServiceId)
      ? { view: 'servicos', path, serviceId: second as ServiceId }
      : NOT_FOUND;
  }

  if (first === 'plataformas' && parts.length === 2) {
    return PLATFORM_IDS.includes(second as PlatformId)
      ? { view: 'plataforma', path, platformId: second as PlatformId }
      : NOT_FOUND;
  }

  if (first === 'blog' && parts.length === 2 && /^[a-z0-9-]+$/.test(second)) {
    return { view: 'artigo', path, param: second };
  }

  return NOT_FOUND;
}

export function viewToPath(view: ViewName): string {
  return VIEW_PATHS[view];
}

export const platformPath = (id: PlatformId) => `/plataformas/${id}`;
export const servicePath = (id: ServiceId) => `/servicos/${id}`;

/** O site de produção nunca mostra shells de desenvolvimento: eles viram 404. */
export function isProductionHost(hostname: string): boolean {
  return hostname === 'underbug.com.br' || hostname === 'www.underbug.com.br';
}

export function useRouter() {
  const [route, setRoute] = useState<Route>(() => parsePath(window.location.pathname));

  useEffect(() => {
    const onPop = () => setRoute(parsePath(window.location.pathname));
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const navigateTo = useCallback((path: string) => {
    const next = parsePath(path);
    if (window.location.pathname !== path) {
      window.history.pushState(null, '', path);
    }
    setRoute(next);
    window.scrollTo(0, 0);
  }, []);

  const navigate = useCallback((view: ViewName) => navigateTo(viewToPath(view)), [navigateTo]);

  return { route, navigate, navigateTo };
}
