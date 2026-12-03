const EXCLUSION_VIOLATION = '23P01';
const NESTED_ERROR_KEYS = ['cause', 'meta', 'driverAdapterError'] as const;
const MAX_DEPTH = 6;

/**
 * 23P01 (violação de EXCLUDE) venha de onde vier: erro do driver `pg` (`code`), erro do
 * adapter (`cause.originalCode`), P2010 de raw query (`meta.code`) ou, em operações de
 * modelo com adapter-pg (Prisma 7.10), P2039 com `meta.driverAdapterError.cause.code`
 * (forma observada). Só olha códigos, nunca a mensagem.
 */
export function isExclusionViolation(error: unknown, depth = 0): boolean {
  if (depth > MAX_DEPTH || typeof error !== 'object' || error === null) return false;
  const e = error as Record<string, unknown>;
  if (e.code === EXCLUSION_VIOLATION || e.originalCode === EXCLUSION_VIOLATION) return true;
  return NESTED_ERROR_KEYS.some((key) => isExclusionViolation(e[key], depth + 1));
}
