/**
 * Espera entre as tentativas de envio de uma linha do `message_log` (spec 5B §5.5.7): 1 min,
 * 5 min, 15 min, 1 h e 6 h; depois da sexta tentativa, `FAILED`.
 */
const DELAYS_MS = [60_000, 300_000, 900_000, 3_600_000, 21_600_000] as const;

/** Tentativas no total (a primeira e as cinco de novo). */
export const MAX_ATTEMPTS = DELAYS_MS.length + 1;

/**
 * Quanto esperar depois de `attempts` tentativas que falharam (contando a que acabou de falhar),
 * ou `null` para desistir.
 */
export function nextAttemptDelayMs(attempts: number): number | null {
  const index = Math.max(attempts, 1) - 1;
  return DELAYS_MS[index] ?? null;
}
