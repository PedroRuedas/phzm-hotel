const EXCLUSION_VIOLATION = '23P01';
const FOREIGN_KEY_VIOLATION = '23503';
const PRISMA_FOREIGN_KEY = 'P2003';
const PRISMA_UNIQUE = 'P2002';
const DEADLOCK_DETECTED = '40P01';
const PRISMA_TRANSACTION_API = 'P2028';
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

/** 40P01 (deadlock detectado), nas mesmas formas de `isExclusionViolation`. */
export function isDeadlock(error: unknown): boolean {
  return hasCode(error, [DEADLOCK_DETECTED]);
}

/**
 * P2028: erro da API de transação interativa do Prisma (estouro de `timeout`/`maxWait`,
 * transação já fechada), tipicamente esperando o lock de quarto de outra transação.
 */
export function isTransactionTimeout(error: unknown): boolean {
  return hasCode(error, [PRISMA_TRANSACTION_API]);
}

/** `tenantId`, `tenant_id` e `TENANT_ID` são o mesmo campo. */
function normalizeField(field: string): string {
  return field.replaceAll('_', '').toLowerCase();
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((f): f is string => typeof f === 'string') : [];
}

function sameFields(got: readonly string[], want: readonly string[]): boolean {
  const a = new Set(got.map(normalizeField));
  const b = new Set(want.map(normalizeField));
  return a.size > 0 && a.size === b.size && [...b].every((f) => a.has(f));
}

/** Índice único violado: nome do índice e/ou campos. */
export interface UniqueTarget {
  index: string;
  fields: readonly string[];
}

/**
 * P2002 do Prisma sobre o índice único `target`. Reconhece as formas:
 * - adapter-pg (Prisma 7.10, observada): `meta.driverAdapterError.cause.constraint.index`
 *   com o nome do índice (ou `.fields`);
 * - motor clássico: `meta.target` com a lista de campos (camelCase ou snake_case).
 * Sem índice nem campos identificáveis → false: na dúvida, a violação não é tratada como
 * sendo daquele índice (e o chamador a propaga).
 */
export function isUniqueViolationOn(error: unknown, target: UniqueTarget): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const e = error as { code?: unknown; meta?: unknown };
  if (e.code !== PRISMA_UNIQUE || typeof e.meta !== 'object' || e.meta === null) return false;
  const meta = e.meta as { target?: unknown; driverAdapterError?: unknown };
  if (sameFields(strings(meta.target), target.fields)) return true;
  const adapter = meta.driverAdapterError as {
    cause?: { constraint?: { index?: unknown; fields?: unknown } };
  } | null;
  const constraint = adapter?.cause?.constraint;
  if (typeof constraint?.index === 'string') return constraint.index === target.index;
  return sameFields(strings(constraint?.fields), target.fields);
}
