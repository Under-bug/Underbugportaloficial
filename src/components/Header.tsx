import React, { useEffect, useRef, useState } from 'react';
import { Menu, X } from 'lucide-react';
import UnderbugLogo from './UnderbugLogo';
import NavLink from './NavLink';

interface HeaderProps {
  /** Caminho atual (ex.: /blog), usado para `aria-current`. */
  currentPath: string;
  onNavigate: (path: string) => void;
}

/** Navegação da V2 (PLANO-V2.md). */
export const NAV_ITEMS: { label: string; href: string }[] = [
  { label: 'Soluções', href: '/solucoes' },
  { label: 'Pacotes', href: '/pacotes' },
  { label: 'Pequenos negócios', href: '/pequenos-negocios' },
  { label: 'Ferramentas grátis', href: '/ferramentas-gratis' },
  { label: 'Sobre', href: '/sobre' },
  { label: 'Blog', href: '/blog' },
];

const CTA = { label: 'Falar com especialista', href: '/contato' };

const FOCUSABLE = 'a[href], button:not([disabled])';

export default function Header({ currentPath, onNavigate }: HeaderProps) {
  const [scrolled, setScrolled] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 20);
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  // Menu móvel: foco no primeiro link ao abrir, Esc fecha e devolve o foco, Tab não sai do menu.
  useEffect(() => {
    if (!menuOpen) return;

    panelRef.current?.querySelector<HTMLElement>(FOCUSABLE)?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setMenuOpen(false);
        toggleRef.current?.focus();
        return;
      }
      if (event.key !== 'Tab') return;
      const items = [
        toggleRef.current,
        ...Array.from(panelRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []),
      ].filter((el): el is HTMLElement => el !== null);
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      if (event.shiftKey && active === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [menuOpen]);

  // Se a janela crescer até o layout desktop, fecha o menu móvel.
  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1024px)');
    const onChange = () => {
      if (mq.matches) setMenuOpen(false);
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const closeMenu = () => setMenuOpen(false);

  const linkBase =
    'text-sm font-medium transition-colors hover:text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-brand-green rounded-sm';

  return (
    <header
      id="main-header"
      className={`fixed top-0 left-0 right-0 z-50 transition-all duration-300 ${
        scrolled || menuOpen ? 'bg-brand-bg/95 border-b border-brand-border backdrop-blur-md py-3' : 'bg-transparent py-5'
      }`}
    >
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
        <div className="flex justify-between items-center gap-6">
          <NavLink
            href="/"
            currentPath={currentPath}
            onNavigate={onNavigate}
            onAfterNavigate={closeMenu}
            aria-label="UnderBug, página inicial"
            className="flex items-center group rounded-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-brand-green"
            id="header-brand-logo"
          >
            <UnderbugLogo size="md" showText={true} className="transition-transform group-hover:scale-[1.02] duration-300" />
          </NavLink>

          <nav aria-label="Principal" className="hidden lg:flex items-center gap-6">
            {NAV_ITEMS.map((item) => (
              <NavLink
                key={item.href}
                href={item.href}
                currentPath={currentPath}
                matchChildren
                onNavigate={onNavigate}
                className={`${linkBase} text-gray-300 aria-[current=page]:text-brand-green`}
              >
                {item.label}
              </NavLink>
            ))}
            <NavLink
              href={CTA.href}
              currentPath={currentPath}
              onNavigate={onNavigate}
              className="px-4 py-2 rounded-lg bg-brand-green text-brand-bg text-sm font-semibold hover:bg-[#46ddab] transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
            >
              {CTA.label}
            </NavLink>
          </nav>

          <button
            ref={toggleRef}
            type="button"
            className="lg:hidden p-2 rounded-md text-gray-200 hover:text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand-green"
            aria-expanded={menuOpen}
            aria-controls="mobile-menu"
            aria-label={menuOpen ? 'Fechar menu' : 'Abrir menu'}
            onClick={() => setMenuOpen((open) => !open)}
          >
            {menuOpen ? <X className="w-6 h-6" aria-hidden="true" /> : <Menu className="w-6 h-6" aria-hidden="true" />}
          </button>
        </div>
      </div>

      {menuOpen && (
        <div id="mobile-menu" ref={panelRef} className="lg:hidden border-t border-brand-border bg-brand-bg">
          <nav aria-label="Principal (celular)" className="max-w-7xl mx-auto px-4 sm:px-6 py-4 flex flex-col gap-1">
            {NAV_ITEMS.map((item) => (
              <NavLink
                key={item.href}
                href={item.href}
                currentPath={currentPath}
                matchChildren
                onNavigate={onNavigate}
                onAfterNavigate={closeMenu}
                className={`${linkBase} block px-2 py-3 text-base text-gray-200 aria-[current=page]:text-brand-green`}
              >
                {item.label}
              </NavLink>
            ))}
            <NavLink
              href={CTA.href}
              currentPath={currentPath}
              onNavigate={onNavigate}
              onAfterNavigate={closeMenu}
              className="mt-3 px-4 py-3 rounded-lg bg-brand-green text-brand-bg text-base font-semibold text-center hover:bg-[#46ddab] transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
            >
              {CTA.label}
            </NavLink>
          </nav>
        </div>
      )}
    </header>
  );
}
