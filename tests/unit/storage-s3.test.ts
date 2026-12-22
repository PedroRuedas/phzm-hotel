import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  getProcessMemoryStorage,
  getStorage,
  setStorageForTests,
  storageConfigured,
} from '@/server/storage/get-storage';
import { MemoryStorage } from '@/server/storage/memory-storage';
import { objectKey } from '@/server/storage/object-key';
import { S3Storage } from '@/server/storage/s3-storage';
import { StorageError } from '@/server/storage/storage';

const T = '0b6f8a2e-1c3d-4e5f-8a9b-0c1d2e3f4a5b';
const D = '9f8e7d6c-5b4a-4321-8fed-cba987654321';
const KEY = objectKey(T, D);
const SECRET = 'segredo-super-secreto-do-bucket';

let requests: Request[];
let responder: (request: Request) => Response | Promise<Response>;

const storage = new S3Storage({
  endpoint: 'https://acc.r2.cloudflarestorage.com',
  bucket: 'bucket',
  accessKeyId: 'AKIDEXEMPLO',
  secretAccessKey: SECRET,
  region: 'auto',
});

beforeEach(() => {
  requests = [];
  responder = () => new Response(null, { status: 200 });
  vi.stubGlobal('fetch', async (input: Request | string, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    requests.push(request.clone());
    return responder(request);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** A requisição `i` que o fetch falso recebeu. */
function sent(i = 0): Request {
  const request = requests[i];
  if (!request) throw new Error(`requisição ${i} não enviada`);
  return request;
}

async function caught(promise: Promise<unknown>): Promise<StorageError> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(StorageError);
  return error as StorageError;
}

describe('S3Storage', () => {
  it('PUT path-style assinado com AWS4-HMAC-SHA256 e os bytes no corpo', async () => {
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0x00, 0x10]);
    await storage.put(KEY, bytes);
    expect(requests).toHaveLength(1);
    const request = sent();
    expect(request.method).toBe('PUT');
    expect(request.url).toBe(`https://acc.r2.cloudflarestorage.com/bucket/${T}/${D}`);
    expect(request.headers.get('authorization')).toMatch(/^AWS4-HMAC-SHA256 /);
    expect(new Uint8Array(await request.arrayBuffer())).toEqual(bytes);
  });

  it('GET devolve os bytes', async () => {
    responder = () => new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    expect(await storage.get(KEY)).toEqual(new Uint8Array([1, 2, 3]));
    expect(sent().method).toBe('GET');
  });

  it('GET 404 devolve null', async () => {
    responder = () => new Response('NoSuchKey', { status: 404 });
    expect(await storage.get(KEY)).toBeNull();
  });

  it('DELETE 404 resolve sem erro', async () => {
    responder = () => new Response(null, { status: 404 });
    await expect(storage.delete(KEY)).resolves.toBeUndefined();
    expect(sent().method).toBe('DELETE');
  });

  it('500 vira UNAVAILABLE sem a chave nem o segredo na mensagem, e sem repetir', async () => {
    responder = () => new Response(`erro ${KEY} ${SECRET}`, { status: 500 });
    const error = await caught(storage.put(KEY, new Uint8Array([1])));
    expect(error.code).toBe('UNAVAILABLE');
    expect(error.message).toBe('UNAVAILABLE');
    expect(error.message).not.toContain(T);
    expect(error.message).not.toContain(SECRET);
    expect(requests).toHaveLength(1);
  });

  it('erro de rede vira UNAVAILABLE', async () => {
    responder = () => {
      throw new TypeError(`fetch failed ${KEY}`);
    };
    const error = await caught(storage.get(KEY));
    expect(error.code).toBe('UNAVAILABLE');
    expect(error.message).not.toContain(T);
  });

  it('chave fora do formato é recusada antes de qualquer requisição', async () => {
    await caught(storage.get('../bucket-alheio/x'));
    expect(requests).toHaveLength(0);
  });

  it('check faz HEAD no bucket e falha com UNAVAILABLE no 403', async () => {
    await expect(storage.check()).resolves.toBeUndefined();
    expect(sent().method).toBe('HEAD');
    expect(sent().url).toBe('https://acc.r2.cloudflarestorage.com/bucket');
    responder = () => new Response(null, { status: 403 });
    expect((await caught(storage.check())).code).toBe('UNAVAILABLE');
  });
});

describe('MemoryStorage', () => {
  it('guarda uma cópia, devolve null para chave ausente e apaga', async () => {
    const memory = new MemoryStorage();
    const bytes = new Uint8Array([5, 6]);
    await memory.put(KEY, bytes);
    bytes[0] = 0;
    expect(await memory.get(KEY)).toEqual(new Uint8Array([5, 6]));
    expect(memory.objects.size).toBe(1);
    await memory.delete(KEY);
    expect(await memory.get(KEY)).toBeNull();
    await expect(memory.delete(KEY)).resolves.toBeUndefined();
    await expect(memory.put('x', bytes)).rejects.toBeInstanceOf(StorageError);
  });
});

describe('getStorage', () => {
  afterEach(() => {
    setStorageForTests(null);
  });

  it('o override de teste vem primeiro', () => {
    const memory = new MemoryStorage();
    setStorageForTests(memory);
    expect(getStorage()).toBe(memory);
    expect(storageConfigured()).toBe(true);
  });

  it('STORAGE_FAKE=1 fora de produção devolve o MemoryStorage do processo', () => {
    vi.stubEnv('STORAGE_FAKE', '1');
    vi.stubEnv('NODE_ENV', 'test');
    const memory = getProcessMemoryStorage();
    expect(memory).toBeInstanceOf(MemoryStorage);
    expect(getStorage()).toBe(memory);
    vi.unstubAllEnvs();
  });

  it('STORAGE_FAKE=1 em produção com endereço público é ignorado', () => {
    vi.stubEnv('STORAGE_FAKE', '1');
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('APP_URL', 'https://hotel.com.br');
    expect(getProcessMemoryStorage()).toBeNull();
    vi.unstubAllEnvs();
  });
});
