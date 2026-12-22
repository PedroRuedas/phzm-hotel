import { assertObjectKey } from './object-key';
import type { ObjectStorage } from './storage';

/** Storage em memória para testes e para o E2E (`STORAGE_FAKE=1`). Guarda cópias. */
export class MemoryStorage implements ObjectStorage {
  readonly objects = new Map<string, Uint8Array>();

  async put(key: string, bytes: Uint8Array): Promise<void> {
    assertObjectKey(key);
    this.objects.set(key, new Uint8Array(bytes));
  }

  async get(key: string): Promise<Uint8Array | null> {
    assertObjectKey(key);
    const bytes = this.objects.get(key);
    return bytes ? new Uint8Array(bytes) : null;
  }

  async delete(key: string): Promise<void> {
    assertObjectKey(key);
    this.objects.delete(key);
  }

  async check(): Promise<void> {}
}
