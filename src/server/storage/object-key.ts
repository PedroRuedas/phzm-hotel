import { StorageError } from './storage';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** UUID estrito, minúsculo (o formato que o Postgres devolve). */
export function isStrictUuid(value: string): boolean {
  return UUID.test(value);
}

/**
 * A chave tem exatamente duas partes separadas por `/`, cada uma um UUID estrito. Isso
 * fecha a porta para `..`, barra invertida, caminho absoluto e qualquer outro truque de
 * caminho em todos os drivers. Fora do formato: `StorageError('NOT_FOUND')`.
 */
export function assertObjectKey(key: string): void {
  const parts = key.split('/');
  if (parts.length !== 2 || !parts.every(isStrictUuid)) throw new StorageError('NOT_FOUND');
}

/** `<tenantId>/<documentId>`, conferida. */
export function objectKey(tenantId: string, documentId: string): string {
  const key = `${tenantId}/${documentId}`;
  assertObjectKey(key);
  return key;
}
