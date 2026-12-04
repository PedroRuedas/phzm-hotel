/**
 * Variáveis de tema que uma marca pode trocar: todas as de `:root` em
 * src/app/globals.css, sem o `--`, exceto `radius` (layout não muda por hotel).
 * Um teste unitário confere esta lista contra o arquivo.
 */
export const THEME_TOKENS = [
  'background',
  'foreground',
  'card',
  'card-foreground',
  'popover',
  'popover-foreground',
  'primary',
  'primary-foreground',
  'secondary',
  'secondary-foreground',
  'muted',
  'muted-foreground',
  'accent',
  'accent-foreground',
  'destructive',
  'success',
  'success-soft',
  'warning',
  'warning-foreground',
  'warning-soft',
  'border',
  'input',
  'ring',
  'chart-1',
  'chart-2',
  'chart-3',
  'chart-4',
  'chart-5',
  'sidebar',
  'sidebar-foreground',
  'sidebar-muted',
  'sidebar-primary',
  'sidebar-primary-foreground',
  'sidebar-accent',
  'sidebar-accent-foreground',
  'sidebar-border',
  'sidebar-ring',
] as const;

export type ThemeToken = (typeof THEME_TOKENS)[number];

export type ThemeTokens = Partial<Record<ThemeToken, string>>;

export interface HotelBrand {
  key: string;
  displayName: string;
  logo: { src: string; alt: string; width: number; height: number };
  /** Caminho público do favicon (PNG quadrado). */
  icon: string;
  light: ThemeTokens;
  dark: ThemeTokens;
}
