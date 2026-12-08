import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { hotelLider } from '@/brands/hotel-lider/brand';
import { BrandLoadingScreen } from '@/components/loading/brand-loading-screen';
import { LoadingRegion } from '@/components/loading/loading-region';
import { RouteProgress } from '@/components/loading/route-progress';
import { Skeleton } from '@/components/ui/skeleton';
import {
  PixPageSkeleton,
  SearchResultsSkeleton,
} from '@/app/(public-booking)/reservar/[tenantSlug]/public-skeletons';

/** Cada classe do atributo `class` do primeiro elemento que casa com `selector` (por data-slot). */
function classesOf(html: string, slot: string): string[] {
  const match = new RegExp(`<[^>]*data-slot="${slot}"[^>]*>`).exec(html);
  if (!match) throw new Error(`data-slot="${slot}" não encontrado em ${html}`);
  const cls = /class="([^"]*)"/.exec(match[0]);
  return cls?.[1]?.split(/\s+/) ?? [];
}

describe('Skeleton', () => {
  it('é decorativo: aria-hidden, sem texto', () => {
    const html = renderToStaticMarkup(createElement(Skeleton, { className: 'h-4 w-24' }));
    expect(html).toMatch(/^<div[^>]*aria-hidden="true"/);
    expect(html).toMatch(/><\/div>$/);
  });

  it('usa só tokens (bg-muted + brilho) e desliga a animação com reduced-motion', () => {
    const classes = classesOf(
      renderToStaticMarkup(createElement(Skeleton, { className: 'h-4 w-24' })),
      'skeleton',
    );
    expect(classes).toEqual(
      expect.arrayContaining([
        'bg-muted',
        'skeleton-sheen',
        'animate-shimmer',
        'motion-reduce:animate-none',
        'h-4',
        'w-24',
      ]),
    );
    // Nenhuma cor fixa: nada de bg-white, bg-gray-*, #hex ou rgb().
    expect(classes.join(' ')).not.toMatch(/white|black|gray|slate|zinc|#[0-9a-f]{3}|rgb\(/i);
  });
});

describe('LoadingRegion', () => {
  const html = renderToStaticMarkup(
    createElement(LoadingRegion, { label: 'Carregando o mapa…' }, createElement(Skeleton)),
  );

  it('anuncia o carregamento: role=status, aria-live=polite, sem aria-busy', () => {
    expect(html).toMatch(/^<div[^>]*role="status"/);
    expect(html).toContain('aria-live="polite"');
    // aria-busy=true numa região viva faz o leitor de tela segurar o anúncio.
    expect(html).not.toContain('aria-busy');
  });

  it('tem o texto só para leitor de tela', () => {
    expect(html).toContain('<span class="sr-only">Carregando o mapa…</span>');
  });

  it('traz a barra de progresso no topo (decorativa), marcada como da região', () => {
    expect(html).toMatch(/data-slot="route-progress"[^>]*data-source="region"/);
  });

  it('sem rótulo, diz "Carregando…"', () => {
    const plain = renderToStaticMarkup(createElement(LoadingRegion, null));
    expect(plain).toContain('<span class="sr-only">Carregando…</span>');
  });
});

describe('RouteProgress', () => {
  const html = renderToStaticMarkup(createElement(RouteProgress));

  it('é fixa (sem layout shift) e escondida do leitor de tela', () => {
    const track = classesOf(html, 'route-progress');
    expect(track).toEqual(expect.arrayContaining(['fixed', 'pointer-events-none']));
    expect(html).toMatch(
      /data-slot="route-progress"[^>]*aria-hidden="true"|aria-hidden="true"[^>]*data-slot="route-progress"/,
    );
  });

  it('desliza na cor primary e fica parada com reduced-motion', () => {
    const bar = classesOf(html, 'route-progress-bar');
    expect(bar).toEqual(
      expect.arrayContaining(['bg-primary', 'animate-progress', 'motion-reduce:animate-none']),
    );
  });

  it('com reduced-motion, mantém a entrada atrasada (só opacidade): não pisca', () => {
    const track = classesOf(html, 'route-progress');
    expect(track).toContain('animate-appear');
    expect(track).not.toContain('motion-reduce:animate-none');
  });
});

describe('BrandLoadingScreen', () => {
  it('com marca: logo do hotel respirando, status e texto para leitor de tela', () => {
    const html = renderToStaticMarkup(
      createElement(BrandLoadingScreen, { brand: hotelLider, label: 'Abrindo a recepção…' }),
    );
    // O next/image põe um <link rel="preload"> antes (vai para o <head>).
    expect(html).toMatch(/<div[^>]*role="status"[^>]*data-slot="brand-loading"/);
    expect(html).not.toContain('aria-busy');
    expect(html).toContain('<span class="sr-only">Abrindo a recepção…</span>');
    expect(html).toContain(`alt="${hotelLider.logo.alt}"`);
    // A respiração vai na própria logo (num invólucro, isolaria o mix-blend da lateral).
    const img = /<img[^>]*class="([^"]*)"/.exec(html)?.[1]?.split(/\s+/);
    expect(img).toEqual(
      expect.arrayContaining([
        'animate-breathe',
        'motion-reduce:animate-none',
        'mix-blend-lighten',
      ]),
    );
  });

  it('sem marca: o monograma do Phzm', () => {
    const html = renderToStaticMarkup(createElement(BrandLoadingScreen, { brand: null }));
    expect(html).toContain('Phzm Hotel');
    expect(html).not.toContain('<img');
    expect(html).toContain('<span class="sr-only">Carregando…</span>');
    expect(classesOf(html, 'brand-loading-mark')).toEqual(
      expect.arrayContaining(['animate-breathe', 'motion-reduce:animate-none']),
    );
  });

  it('com reduced-motion, a entrada atrasada continua (a tela não pisca)', () => {
    const html = renderToStaticMarkup(createElement(BrandLoadingScreen, { brand: null }));
    const screen = classesOf(html, 'brand-loading');
    expect(screen).toContain('animate-appear-late');
    expect(screen).not.toContain('motion-reduce:animate-none');
  });
});

describe('PixPageSkeleton', () => {
  it('entra com atraso também com reduced-motion, sem aria-busy', () => {
    const html = renderToStaticMarkup(createElement(PixPageSkeleton));
    const overlay = classesOf(html, 'pix-skeleton');
    expect(overlay).toContain('animate-appear-late');
    expect(overlay).not.toContain('motion-reduce:animate-none');
    expect(html).not.toContain('aria-busy');
  });
});

describe('SearchResultsSkeleton', () => {
  it('é uma região de status sem aria-busy', () => {
    const html = renderToStaticMarkup(createElement(SearchResultsSkeleton));
    expect(html).toMatch(/^<div[^>]*role="status"/);
    expect(html).not.toContain('aria-busy');
  });
});
