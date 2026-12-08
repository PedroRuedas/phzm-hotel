'use client';

import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';

/**
 * Tela de carregamento que cobre a página (entrar → painel, criar a reserva → Pix): vai para o
 * `<body>` (fora de qualquer contexto de empilhamento) e deixa o resto da página `inert`
 * enquanto está montada, para o teclado e o leitor de tela não ficarem atrás dela.
 * Só monte no cliente, depois de uma ação do usuário (usa `document`).
 */
export function BlockingOverlay({ children }: { children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const own = ref.current;
    const made = [...document.body.children].filter(
      (el): el is HTMLElement => el instanceof HTMLElement && el !== own && !el.inert,
    );
    for (const el of made) el.inert = true;
    return () => {
      for (const el of made) el.inert = false;
    };
  }, []);
  return createPortal(
    <div ref={ref} data-slot="blocking-overlay">
      {children}
    </div>,
    document.body,
  );
}
