import { describe, expect, it } from 'vitest';

import { BOTTOM_BAR_LIMIT, bottomBarFor } from '@/app/(app)/[tenantSlug]/_shell/nav-items';

const keys = (items: Array<{ key: string }>) => items.map((i) => i.key);

describe('bottomBarFor', () => {
  it('dono: 4 itens disponíveis na barra, o resto em "Mais" (disponíveis antes de "em breve")', () => {
    const { bar, more } = bottomBarFor('owner');
    expect(keys(bar)).toEqual(['hoje', 'mapa', 'reservas', 'equipe']);
    expect(bar.every((i) => i.available)).toBe(true);
    expect(keys(more)).toEqual(['quartos', 'tarifas', 'configuracoes', 'pagamentos', 'governanca']);
    expect(more.filter((i) => !i.available).map((i) => i.key)).toEqual(['governanca']);
  });

  it('recepção: Quartos e Tarifas nunca aparecem; "em breve" fica fora da barra', () => {
    const { bar, more } = bottomBarFor('front_desk');
    expect(keys(bar)).toEqual(['hoje', 'mapa', 'reservas', 'equipe']);
    expect(keys([...bar, ...more])).not.toContain('quartos');
    expect(keys(more)).toEqual(['governanca']);
  });

  it('Pagamentos: dono e gerente veem; recepção e governança não', () => {
    for (const role of ['owner', 'manager'] as const) {
      const { bar, more } = bottomBarFor(role);
      expect(keys([...bar, ...more])).toContain('pagamentos');
    }
    for (const role of ['front_desk', 'housekeeping'] as const) {
      const { bar, more } = bottomBarFor(role);
      expect(keys([...bar, ...more])).not.toContain('pagamentos');
    }
  });

  it('a barra (com o "Mais") cabe no limite de 5 alvos', () => {
    for (const role of ['owner', 'manager', 'front_desk', 'housekeeping'] as const) {
      const { bar } = bottomBarFor(role);
      expect(bar.length + 1).toBeLessThanOrEqual(BOTTOM_BAR_LIMIT);
    }
  });
});
