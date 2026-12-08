/**
 * Contagem regressiva pelo relógio do servidor. O relógio do celular do hóspede pode estar
 * adiantado ou atrasado, então a página manda a hora do servidor (e cada consulta de status
 * manda de novo): o skew corrige o `Date.now()` do navegador.
 */

/** Diferença servidor − navegador, em ms (positivo: o navegador está atrasado). */
export function clockSkew(serverNowIso: string, clientNow: number): number {
  const server = Date.parse(serverNowIso);
  return Number.isFinite(server) ? server - clientNow : 0;
}

/** Quanto falta até `untilIso` na hora do servidor (`clientNow + skew`); nunca negativo. */
export function remainingMs(untilIso: string, clientNow: number, skew: number): number {
  return Math.max(0, Date.parse(untilIso) - (clientNow + skew));
}

/** "29:58", "0:05" ou "2:01:01" (segundos inteiros, sem arredondar para cima). */
export function formatRemaining(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}
