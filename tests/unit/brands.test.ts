import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { contrastRatio, parseOklch } from '@/brands/contrast';
import { BRANDS, brandStyleSheet, getBrand } from '@/brands/registry';
import { THEME_TOKENS, type HotelBrand, type ThemeToken } from '@/brands/types';

const ROOT = path.resolve(__dirname, '../..');
const css = readFileSync(path.join(ROOT, 'src/app/globals.css'), 'utf8');

/** Lê as variáveis de um bloco `<seletor> { … }` de globals.css. */
function parseBlock(selector: string): Record<string, string> {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`^${escaped}\\s*\\{([^}]*)\\}`, 'm').exec(css);
  if (!match?.[1]) throw new Error(`bloco ${selector} não encontrado em globals.css`);
  const vars: Record<string, string> = {};
  for (const m of match[1].matchAll(/--([a-z0-9-]+)\s*:\s*([^;]+);/g)) {
    vars[m[1]!] = m[2]!.trim();
  }
  return vars;
}

const ROOT_VARS = parseBlock(':root');
const DARK_VARS = parseBlock('.dark');

function effective(brand: HotelBrand, mode: 'light' | 'dark'): Record<string, string> {
  return mode === 'light'
    ? { ...ROOT_VARS, ...brand.light }
    : { ...ROOT_VARS, ...DARK_VARS, ...brand.dark };
}

const TEXT_PAIRS: Array<[ThemeToken, ThemeToken]> = [
  ['foreground', 'background'],
  ['card-foreground', 'card'],
  ['primary-foreground', 'primary'],
  ['sidebar-foreground', 'sidebar'],
  ['sidebar-primary-foreground', 'sidebar-primary'],
  ['accent-foreground', 'accent'],
  ['muted-foreground', 'background'],
  ['warning-foreground', 'warning'],
  ['popover-foreground', 'popover'],
  ['secondary-foreground', 'secondary'],
  ['sidebar-accent-foreground', 'sidebar-accent'],
  ['muted-foreground', 'muted'],
  ['muted-foreground', 'card'],
];
/** Contornos e cores de UI usadas como texto curto/ícone: 3:1. */
const UI_PAIRS: Array<[ThemeToken, ThemeToken]> = [
  ['ring', 'background'],
  ['input', 'background'],
  ['sidebar-muted', 'sidebar'],
  ['success', 'background'],
  ['destructive', 'background'],
];

describe('contrastRatio', () => {
  it('branco contra preto ≈ 21', () => {
    const ratio = contrastRatio('oklch(1 0 0)', 'oklch(0 0 0)');
    expect(Math.abs(ratio - 21)).toBeLessThanOrEqual(0.1);
  });

  it('uma cor contra ela mesma = 1', () => {
    expect(contrastRatio('oklch(0.54 0.135 40)', 'oklch(0.54 0.135 40)')).toBe(1);
  });
});

describe('THEME_TOKENS', () => {
  it('lista exatamente as variáveis de :root em globals.css, exceto radius', () => {
    const fromCss = Object.keys(ROOT_VARS)
      .filter((k) => k !== 'radius')
      .sort();
    expect([...THEME_TOKENS].sort()).toEqual(fromCss);
  });
});

describe('getBrand', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('devolve null para chave nula', () => {
    expect(getBrand(null)).toBeNull();
    expect(getBrand(undefined)).toBeNull();
  });

  it('devolve null e avisa para chave desconhecida', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(getBrand('nao-existe')).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('encontra o Hotel Líder', () => {
    expect(getBrand('hotel-lider')?.displayName).toBe('Hotel Líder');
  });
});

describe('brandStyleSheet', () => {
  it('gera só o bloco claro quando o escuro está vazio', () => {
    const brand: HotelBrand = {
      key: 'teste',
      displayName: 'Teste',
      logo: { src: '/x.png', alt: 'x', width: 1, height: 1 },
      icon: '/x.png',
      light: { primary: 'oklch(0.5 0.1 150)' },
      dark: {},
    };
    const sheet = brandStyleSheet(brand);
    expect(sheet).toContain(':root:not(.dark){--primary:oklch(0.5 0.1 150);}');
    expect(sheet).not.toContain(':root.dark');
  });
});

describe.each(Object.values(BRANDS).map((b) => [b.key, b] as const))('marca %s', (_key, brand) => {
  describe.each(['light', 'dark'] as const)('modo %s', (mode) => {
    const tokens = effective(brand, mode);

    it.each(TEXT_PAIRS)('%s sobre %s ≥ 4.5', (fg, bg) => {
      expect(contrastRatio(tokens[fg]!, tokens[bg]!)).toBeGreaterThanOrEqual(4.5);
    });

    it.each(UI_PAIRS)('%s sobre %s ≥ 3', (fg, bg) => {
      expect(contrastRatio(tokens[fg]!, tokens[bg]!)).toBeGreaterThanOrEqual(3);
    });

    it.each(['sidebar-primary', 'accent', 'sidebar-ring', 'chart-1'] as const)(
      'destructive distinto de %s (ΔL ≥ 0.08 ou Δmatiz ≥ 15°)',
      (other) => {
        const d = parseOklch(tokens.destructive!);
        const o = parseOklch(tokens[other]!);
        const dl = Math.abs(d.l - o.l);
        const raw = Math.abs(d.h - o.h) % 360;
        const dh = Math.min(raw, 360 - raw);
        expect(dl >= 0.08 || dh >= 15).toBe(true);
      },
    );

    // A logo usa `mix-blend-lighten` na lateral e no login: só funciona sobre fundo escuro.
    it('sidebar é escura (L ≤ 0.35)', () => {
      expect(parseOklch(tokens.sidebar!).l).toBeLessThanOrEqual(0.35);
    });

    it('usa só cores oklch(L C H)', () => {
      for (const value of Object.values(mode === 'light' ? brand.light : brand.dark)) {
        expect(() => parseOklch(value)).not.toThrow();
      }
    });
  });

  it('accent no modo claro é fundo suave (L ≥ 0.9), não cor sólida', () => {
    expect(parseOklch(effective(brand, 'light').accent!).l).toBeGreaterThanOrEqual(0.9);
  });

  it('logo e ícone existem em public/', () => {
    expect(existsSync(path.join(ROOT, 'public', brand.logo.src))).toBe(true);
    expect(existsSync(path.join(ROOT, 'public', brand.icon))).toBe(true);
  });
});
