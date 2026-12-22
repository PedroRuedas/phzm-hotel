/**
 * Armazenamento das fotos de documento (Fase 5B, §5.1.1). Os bytes chegam já cifrados
 * (`sealBytes`); o storage só guarda e devolve. A chave é sempre `<tenantId>/<documentId>`
 * (`objectKey`), sem nome de arquivo nem dado pessoal.
 */
export interface ObjectStorage {
  put(key: string, bytes: Uint8Array): Promise<void>;
  /** `null` quando a chave não existe. */
  get(key: string): Promise<Uint8Array | null>;
  /** Apagar chave inexistente não é erro. */
  delete(key: string): Promise<void>;
  /** Confere se o storage responde (usado pelo health e pela tela de configuração). */
  check(): Promise<void>;
}

export type StorageErrorCode = 'NOT_CONFIGURED' | 'UNAVAILABLE' | 'NOT_FOUND';

/**
 * A mensagem é só o código: nunca a chave, o caminho, a URL ou a credencial (vai para
 * log, Sentry e `last_error`).
 */
export class StorageError extends Error {
  readonly code: StorageErrorCode;

  constructor(code: StorageErrorCode) {
    super(code);
    this.name = 'StorageError';
    this.code = code;
  }
}
