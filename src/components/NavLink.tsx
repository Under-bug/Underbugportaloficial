import React from 'react';

interface NavLinkProps extends Omit<React.AnchorHTMLAttributes<HTMLAnchorElement>, 'href' | 'onClick'> {
  href: string;
  /** Navegação client-side; só é chamada em clique simples com o botão principal. */
  onNavigate: (path: string) => void;
  /** Chamado depois de navegar (ex.: fechar o menu móvel). */
  onAfterNavigate?: () => void;
  /** Rota atual, para marcar `aria-current="page"` quando o link aponta para ela. */
  currentPath?: string;
  /** Marca como atual também as rotas filhas (ex.: /blog/artigo). */
  matchChildren?: boolean;
}

/**
 * Âncora real: clique normal navega pelo roteador; Ctrl/Cmd/Shift/Alt, botão do meio,
 * `target` e download seguem o comportamento nativo do navegador (nova aba, etc.).
 */
export default function NavLink({
  href,
  onNavigate,
  onAfterNavigate,
  currentPath,
  matchChildren = false,
  target,
  download,
  children,
  ...rest
}: NavLinkProps) {
  const isCurrent =
    currentPath !== undefined &&
    (currentPath === href || (matchChildren && href !== '/' && currentPath.startsWith(href + '/')));

  const handleClick = (event: React.MouseEvent<HTMLAnchorElement>) => {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey ||
      (target && target !== '_self') ||
      download !== undefined
    ) {
      return;
    }
    event.preventDefault();
    onNavigate(href);
    onAfterNavigate?.();
  };

  return (
    <a
      {...rest}
      href={href}
      target={target}
      download={download}
      onClick={handleClick}
      aria-current={isCurrent ? 'page' : undefined}
    >
      {children}
    </a>
  );
}
