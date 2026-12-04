/**
 * Patch de update: uma chave presente com `undefined` conta como ausente. Sem isso,
 * `{ ...gravado, ...patch }` apagaria o valor gravado (e o schema poria o padrão), e o
 * audit listaria um campo que não mudou. `null` continua sendo um valor (limpar o campo).
 */
export function definedOnly<T extends Record<string, unknown>>(input: T): T {
  return Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) as T;
}
