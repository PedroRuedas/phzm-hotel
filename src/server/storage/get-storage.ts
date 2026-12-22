import { fakeAllowed, getEnv } from '@/env';

import { DiskStorage } from './disk-storage';
import { MemoryStorage } from './memory-storage';
import { S3Storage } from './s3-storage';
import type { ObjectStorage } from './storage';

let override: ObjectStorage | null = null;
let memory: MemoryStorage | null = null;
let disk: DiskStorage | null = null;
let s3: S3Storage | null = null;

/**
 * O `MemoryStorage` do processo quando `STORAGE_FAKE=1` e o app não está no ar de verdade
 * (mesma trava do `MP_FAKE`: fora de produção, ou em produção só com `APP_URL` local).
 * Num endereço público a flag é ignorada. Senão `null`.
 */
export function getProcessMemoryStorage(): MemoryStorage | null {
  if (!fakeAllowed('STORAGE_FAKE')) return null;
  memory ??= new MemoryStorage();
  return memory;
}

/**
 * Storage do processo, nesta ordem: o injetado por `setStorageForTests`; o `MemoryStorage`
 * do processo (`STORAGE_FAKE=1`); `STORAGE_DRIVER=disk` → `DiskStorage` em `STORAGE_DIR`;
 * `STORAGE_DRIVER=s3` → `S3Storage`; nada → `null` (documentos "não configurados").
 */
export function getStorage(): ObjectStorage | null {
  if (override) return override;
  const processMemory = getProcessMemoryStorage();
  if (processMemory) return processMemory;
  const env = getEnv();
  if (env.STORAGE_DRIVER === 'disk') {
    disk ??= new DiskStorage(env.STORAGE_DIR);
    return disk;
  }
  if (env.STORAGE_DRIVER === 's3') {
    // O `superRefine` do env já exige as quatro credenciais com STORAGE_DRIVER=s3.
    if (!env.S3_ENDPOINT || !env.S3_BUCKET || !env.S3_ACCESS_KEY_ID || !env.S3_SECRET_ACCESS_KEY) {
      return null;
    }
    s3 ??= new S3Storage({
      endpoint: env.S3_ENDPOINT,
      bucket: env.S3_BUCKET,
      accessKeyId: env.S3_ACCESS_KEY_ID,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY,
      region: env.S3_REGION,
    });
    return s3;
  }
  return null;
}

export function storageConfigured(): boolean {
  return getStorage() !== null;
}

/** Só para testes: `null` volta ao padrão. */
export function setStorageForTests(storage: ObjectStorage | null): void {
  override = storage;
}
