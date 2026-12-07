import { describe, expect, it } from 'vitest';

import { isReservedSlug, slugify } from '@/modules/tenants/slug';

describe('slugify', () => {
  it('minúsculas, sem acento e com hífens', () => {
    expect(slugify('Pousada Água Viva!')).toBe('pousada-agua-viva');
  });

  it('colapsa hífens e espaços repetidos', () => {
    expect(slugify('  Hotel --- Sol   &  Mar  ')).toBe('hotel-sol-mar');
  });

  it('corta em 48 caracteres sem deixar hífen na ponta', () => {
    const slug = slugify('a'.repeat(47) + ' bbbb');
    expect(slug.length).toBeLessThanOrEqual(48);
    expect(slug.endsWith('-')).toBe(false);
    expect(slugify('x'.repeat(100))).toHaveLength(48);
  });
});

describe('isReservedSlug', () => {
  it('reconhece slugs reservados', () => {
    expect(isReservedSlug('api')).toBe(true);
    expect(isReservedSlug('_next')).toBe(true);
    expect(isReservedSlug('pousada-agua-viva')).toBe(false);
  });
});

describe('slugs reservados x rotas do app (I3)', () => {
  it('reserva convite e os nomes de rota futuros', () => {
    for (const s of [
      'convite',
      'conta',
      'ajuda',
      'suporte',
      'login',
      'signup',
      'www',
      'health',
      'robots',
      'sitemap',
      'reservas',
      'reservar',
      'r',
      'p',
      'icon',
      'apple-icon',
      'opengraph-image',
      'twitter-image',
      'manifest',
    ]) {
      expect(isReservedSlug(s), s).toBe(true);
    }
  });

  it('todo diretório de rota de topo em src/app (inclusive dentro de grupos) é reservado', async () => {
    const { readdirSync } = await import('node:fs');
    const { join } = await import('node:path');
    const appDir = join(process.cwd(), 'src', 'app');
    const dirs = (p: string) =>
      readdirSync(p, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
    // Desce recursivamente em pastas (grupo); as demais, exceto @slot, são segmentos de URL.
    const topLevelRoutes = (p: string): string[] =>
      dirs(p).flatMap((name) => {
        if (/^\(.*\)$/.test(name)) return topLevelRoutes(join(p, name));
        if (name.startsWith('@')) return [];
        return [name];
      });
    const routes = topLevelRoutes(appDir).filter((n) => !n.startsWith('[') && !n.startsWith('_'));
    // Guarda do instrumento: uma listagem vazia não prova nada.
    expect(routes).toEqual(expect.arrayContaining(['api', 'cadastro', 'entrar', 'convite']));
    for (const r of routes) expect(isReservedSlug(r), r).toBe(true);
  });
});
