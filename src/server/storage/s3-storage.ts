import { AwsClient } from 'aws4fetch';

import { assertObjectKey } from './object-key';
import { StorageError, type ObjectStorage } from './storage';

export type S3StorageConfig = {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
};

const TIMEOUT_MS = 15_000;

/**
 * Fotos de documento num bucket S3 compatível (Cloudflare R2 em produção, §5.1.1). URL
 * path-style `${endpoint}/${bucket}/${key}`, assinatura SigV4 pelo `aws4fetch`, 15 s por
 * requisição e nenhuma repetição automática (quem chama decide; o padrão do `aws4fetch`
 * repetiria por até 25 s). Qualquer falha vira `StorageError('UNAVAILABLE')`, sem chave,
 * URL ou credencial na mensagem.
 */
export class S3Storage implements ObjectStorage {
  private readonly client: AwsClient;
  private readonly base: string;

  constructor(cfg: S3StorageConfig) {
    this.client = new AwsClient({
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
      service: 's3',
      region: cfg.region,
      retries: 0,
    });
    this.base = `${cfg.endpoint.replace(/\/+$/, '')}/${cfg.bucket}`;
  }

  private async send(method: string, key: string | null, body?: Uint8Array): Promise<Response> {
    if (key !== null) assertObjectKey(key);
    const url = key === null ? this.base : `${this.base}/${key}`;
    try {
      return await this.client.fetch(url, {
        method,
        // Cópia com `ArrayBuffer` próprio (o tipo de corpo do fetch não aceita SharedArrayBuffer).
        body: body ? body.slice() : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new StorageError('UNAVAILABLE');
    }
  }

  private static async fail(response: Response): Promise<never> {
    await response.body?.cancel().catch(() => undefined);
    throw new StorageError('UNAVAILABLE');
  }

  async put(key: string, bytes: Uint8Array): Promise<void> {
    const response = await this.send('PUT', key, bytes);
    if (!response.ok) return S3Storage.fail(response);
    await response.body?.cancel().catch(() => undefined);
  }

  async get(key: string): Promise<Uint8Array | null> {
    const response = await this.send('GET', key);
    if (response.status === 404) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    if (!response.ok) return S3Storage.fail(response);
    try {
      return new Uint8Array(await response.arrayBuffer());
    } catch {
      throw new StorageError('UNAVAILABLE');
    }
  }

  async delete(key: string): Promise<void> {
    const response = await this.send('DELETE', key);
    if (!response.ok && response.status !== 404) return S3Storage.fail(response);
    await response.body?.cancel().catch(() => undefined);
  }

  /** `HEAD` no bucket: confere endpoint, credencial e existência do bucket. */
  async check(): Promise<void> {
    const response = await this.send('HEAD', null);
    if (!response.ok) return S3Storage.fail(response);
    await response.body?.cancel().catch(() => undefined);
  }
}
