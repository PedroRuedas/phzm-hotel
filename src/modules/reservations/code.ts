import { randomInt } from 'node:crypto';

/** Sem 0/O, 1/I/L: o código é ditado por telefone e lido em papel. */
export const RESERVATION_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const LENGTH = 6;

/** Fonte padrão: CSPRNG, uniforme em [0, 1). */
function cryptoRandom(): number {
  return randomInt(0, 2 ** 32) / 2 ** 32;
}

/**
 * Código de 6 caracteres do alfabeto acima (31^6 ≈ 887 mi). Único por hotel pelo unique
 * (tenant_id, code); quem grava tenta de novo se colidir. `random` em [0, 1) é injetável
 * para teste.
 */
export function generateReservationCode(random: () => number = cryptoRandom): string {
  const n = RESERVATION_CODE_ALPHABET.length;
  let code = '';
  for (let i = 0; i < LENGTH; i++) {
    const r = random();
    // Fonte defeituosa (1, negativo, NaN) não produz caractere fora do alfabeto.
    const index = Number.isFinite(r) ? Math.min(n - 1, Math.max(0, Math.floor(r * n))) : 0;
    code += RESERVATION_CODE_ALPHABET[index];
  }
  return code;
}
