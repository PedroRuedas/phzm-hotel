const EXCLUSION_VIOLATION = '23P01';
const FOREIGN_KEY_VIOLATION = '23503';
const PRISMA_FOREIGN_KEY = 'P2003';
const NESTED_ERROR_KEYS = ['cause', 'meta', 'driverAdapterError'] as const;
const MAX_DEPTH = 6;

function hasCode(error: unknown, codes: readonly string[], depth = 0): boolean {
  if (depth > MAX_DEPTH || typeof error !== 'object' || error === null) return false;
  const e = error as Record<string, unknown>;
  if (codes.some((c) => e.code === c || e.originalCode === c)) return true;
  return NESTED_ERROR_KEYS.some((key) => hasCode(e[key], codes, depth + 1));
}

/**
 * 23P01 (violação de EXCLUDE) venha de onde vier: erro do driver `pg` (`code`), erro do
 * adapter (`cause.originalCode`), P2010 de raw query (`meta.code`) ou, em operações de
 * modelo com adapter-pg (Prisma 7.10), P2039 com `meta.driverAdapterError.cause.code`
 * (forma observada). Só olha códigos, nunca a mensagem.
 */
export function isExclusionViolation(error: unknown): boolean {
  return hasCode(error, [EXCLUSION_VIOLATION]);
}

/** Violação de FK: P2003 do Prisma ou 23503 do Postgres, nas mesmas formas acima. */
export function isForeignKeyViolation(error: unknown): boolean {
  return hasCode(error, [PRISMA_FOREIGN_KEY, FOREIGN_KEY_VIOLATION]);
}
