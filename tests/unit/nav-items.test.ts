import { describe, expect, it } from 'vitest';

import { BOTTOM_BAR_LIMIT, bottomBarFor } from '@/app/(app)/[tenantSlug]/_shell/nav-items';

const keys = (items: Array<{ key: string }>) => items.map((i) => i.key);

describe('bottomBarFor', () => {
  it('dono: 4 itens disponíveis na barra, o resto em "Mais"', () => {
    const { bar, more } = bottomBarFor('owner');
    expect(keys(bar)).toEqual(['hoje', 'mapa', 'reservas', 'governanca']);
    expect(bar.every((i) => i.available)).toBe(true);
    expect(keys(more)).toEqual([
      'indicadores',
      'equipe',
      'quartos',
      'tarifas',
      'configuracoes',
      'pagamentos',
      'mensagens',
      'fnrh',
      'assinatura',
    ]);
    expect(more.filter((i) => !i.available)).toEqual([]);
  });

  it('recepção: Quartos e Tarifas nunca aparecem', () => {
    const { bar, more } = bottomBarFor('front_desk');
    expect(keys(bar)).toEqual(['hoje', 'mapa', 'reservas', 'governanca']);
    expect(keys([...bar, ...more])).not.toContain('quartos');
    expect(keys(more)).toEqual(['equipe', 'assinatura']);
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

describe('Mensagens', () => {
  it('dono e gerente veem; recepção e limpeza não', () => {
    for (const role of ['owner', 'manager'] as const) {
      const { bar, more } = bottomBarFor(role);
      expect(keys([...bar, ...more])).toContain('mensagens');
    }
    for (const role of ['front_desk', 'housekeeping'] as const) {
      const { bar, more } = bottomBarFor(role);
      expect(keys([...bar, ...more])).not.toContain('mensagens');
    }
  });
});

describe('Ficha do governo', () => {
  it('dono e gerente veem; recepção e limpeza não', () => {
    for (const role of ['owner', 'manager'] as const) {
      const { bar, more } = bottomBarFor(role);
      expect(keys([...bar, ...more])).toContain('fnrh');
    }
    for (const role of ['front_desk', 'housekeeping'] as const) {
      const { bar, more } = bottomBarFor(role);
      expect(keys([...bar, ...more])).not.toContain('fnrh');
    }
  });
});

describe('Indicadores', () => {
  it('dono e gerente veem; recepção e limpeza não', () => {
    for (const role of ['owner', 'manager'] as const) {
      const { bar, more } = bottomBarFor(role);
      expect(keys([...bar, ...more])).toContain('indicadores');
    }
    for (const role of ['front_desk', 'housekeeping'] as const) {
      const { bar, more } = bottomBarFor(role);
      expect(keys([...bar, ...more])).not.toContain('indicadores');
    }
  });
});
