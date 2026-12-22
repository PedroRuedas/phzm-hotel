import { mkdtemp, rm, stat, symlink, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DiskStorage } from '@/server/storage/disk-storage';
import { assertObjectKey, objectKey } from '@/server/storage/object-key';
import { StorageError } from '@/server/storage/storage';

const T = '0b6f8a2e-1c3d-4e5f-8a9b-0c1d2e3f4a5b';
const D = '9f8e7d6c-5b4a-4321-8fed-cba987654321';
const D2 = '11111111-2222-4333-8444-555555555555';

const plenty = async () => ({ bavail: 100 * 1024 ** 3, bsize: 1 });

describe('assertObjectKey', () => {
  it('aceita <tenantId>/<documentId> com dois UUIDs minúsculos', () => {
    expect(() => assertObjectKey(`${T}/${D}`)).not.toThrow();
    expect(objectKey(T, D)).toBe(`${T}/${D}`);
  });

  it.each([
    ['../x'],
    ['a/b'],
    [`${T}/${D.toUpperCase()}`],
    [`${T}/9f8e7d6c-5b4a-4321-8fedcba987654321`],
    [`${T}/${D}/${D2}`],
    [`${T}\\${D}`],
    [`${T}/${D}\n`],
  ])('recusa %j', (key) => {
    expect(() => assertObjectKey(key)).toThrow(StorageError);
  });

  it('objectKey recusa id fora do formato', () => {
    expect(() => objectKey('..', D)).toThrow(StorageError);
  });
});

describe('DiskStorage', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'phzm-storage-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('grava e lê de volta os mesmos bytes', async () => {
    const storage = new DiskStorage(root, { statfs: plenty });
    const bytes = new Uint8Array([1, 2, 3, 250, 0, 7]);
    await storage.put(objectKey(T, D), bytes);
    expect(await storage.get(objectKey(T, D))).toEqual(bytes);
  });

  it.skipIf(process.platform === 'win32')('grava o arquivo com permissão 0600', async () => {
    const storage = new DiskStorage(root, { statfs: plenty });
    await storage.put(objectKey(T, D), new Uint8Array([1]));
    const info = await stat(path.join(root, T, D));
    expect(info.mode & 0o777).toBe(0o600);
  });

  it('get de chave inexistente devolve null', async () => {
    const storage = new DiskStorage(root, { statfs: plenty });
    expect(await storage.get(objectKey(T, D))).toBeNull();
  });

  it('delete de chave inexistente não é erro, e delete apaga', async () => {
    const storage = new DiskStorage(root, { statfs: plenty });
    await expect(storage.delete(objectKey(T, D))).resolves.toBeUndefined();
    await storage.put(objectKey(T, D), new Uint8Array([9]));
    await storage.delete(objectKey(T, D));
    expect(await storage.get(objectKey(T, D))).toBeNull();
  });

  it('put recusa com UNAVAILABLE quando o volume tem menos de 2 GB livres', async () => {
    const storage = new DiskStorage(root, {
      statfs: async () => ({ bavail: 1024 ** 3, bsize: 1 }),
    });
    const error = await storage.put(objectKey(T, D), new Uint8Array([1])).catch((e) => e);
    expect(error).toBeInstanceOf(StorageError);
    expect((error as StorageError).code).toBe('UNAVAILABLE');
    expect((error as StorageError).message).toBe('UNAVAILABLE');
    expect(await storage.get(objectKey(T, D))).toBeNull();
  });

  it('get não segue link simbólico plantado no lugar da chave', async (ctx) => {
    const storage = new DiskStorage(root, { statfs: plenty });
    const outside = path.join(root, 'fora.txt');
    await writeFile(outside, 'segredo');
    await mkdir(path.join(root, T), { recursive: true });
    try {
      await symlink(outside, path.join(root, T, D));
    } catch (error) {
      // Windows sem modo desenvolvedor não deixa criar link simbólico.
      if ((error as NodeJS.ErrnoException).code === 'EPERM') ctx.skip();
      throw error;
    }
    await expect(storage.get(objectKey(T, D))).rejects.toBeInstanceOf(StorageError);
  });

  it('listKeys devolve as chaves gravadas e ignora arquivos estranhos', async () => {
    const storage = new DiskStorage(root, { statfs: plenty });
    await storage.put(objectKey(T, D), new Uint8Array([1]));
    await storage.put(objectKey(T, D2), new Uint8Array([2]));
    await writeFile(path.join(root, T, 'lixo.tmp'), 'x');
    const keys: string[] = [];
    for await (const entry of storage.listKeys()) {
      expect(entry.mtime).toBeInstanceOf(Date);
      keys.push(entry.key);
    }
    expect(keys.sort()).toEqual([objectKey(T, D2), objectKey(T, D)].sort());
  });

  it('check grava e apaga um arquivo de teste', async () => {
    const storage = new DiskStorage(root, { statfs: plenty });
    await expect(storage.check()).resolves.toBeUndefined();
    const keys: string[] = [];
    for await (const entry of storage.listKeys()) keys.push(entry.key);
    expect(keys).toEqual([]);
  });

  it('check falha com UNAVAILABLE quando a raiz não é gravável', async () => {
    const file = path.join(root, 'arquivo');
    await writeFile(file, 'x');
    const storage = new DiskStorage(path.join(file, 'sub'), { statfs: plenty });
    const error = await storage.check().catch((e) => e);
    expect(error).toBeInstanceOf(StorageError);
    expect((error as StorageError).code).toBe('UNAVAILABLE');
  });
});
