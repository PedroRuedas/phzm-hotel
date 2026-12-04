/**
 * Contraste WCAG entre duas cores `oklch(L C H)`, no formato de globals.css.
 * OKLCH → OKLab → sRGB linear (canais clampados em [0,1]) → luminância relativa.
 */

/** Lê `oklch(L C H)` (formato de globals.css); lança erro em qualquer outro formato. */
export function parseOklch(color: string): { l: number; c: number; h: number } {
  const m = /^oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\)$/.exec(color.trim());
  if (!m) throw new Error(`Cor fora do formato oklch(L C H): ${color}`);
  return { l: Number(m[1]), c: Number(m[2]), h: Number(m[3]) };
}

const clamp = (v: number) => Math.min(1, Math.max(0, v));

function luminance(color: string): number {
  const { l: L, c: C, h: H } = parseOklch(color);
  const rad = (H * Math.PI) / 180;
  const a = C * Math.cos(rad);
  const b = C * Math.sin(rad);

  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;

  const r = clamp(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s);
  const g = clamp(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s);
  const bl = clamp(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s);

  return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
}

export function contrastRatio(a: string, b: string): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}
