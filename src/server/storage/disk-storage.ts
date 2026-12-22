import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, statfs, unlink } from 'node:fs/promises';
import path from 'node:path';

import { assertObjectKey, isStrictUuid } from './object-key';
import { StorageError, type ObjectStorage } from './storage';

type StatfsResult = { bavail: number | bigint; bsize: number | bigint };

export type DiskStorageDeps = {
  /** Espaço livre do volume; padrão `fs.statfs`. Injetável nos testes. */
  statfs?: (dir: string) => Promise<StatfsResult>;
  /** Piso de espaço livre para aceitar um `put` (padrão 2 GB: no piloto o volume divide o disco com o Postgres). */
  minFreeBytes?: number;
};

// No Windows não existe O_NOFOLLOW; lá vale só a conferência com `lstat`.
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

function errno(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

/**
 * Fotos de documento num diretório local (volume do Railway no piloto, §5.1.1). Uma pasta
 * por hotel, escrita atômica (temporário + `rename`), permissão 0600, nunca segue link
 * simbólico. Erros de disco viram `StorageError('UNAVAILABLE')`, sem caminho na mensagem.
 */
export class DiskStorage implements ObjectStorage {
  private readonly root: string;
  private readonly statfs: (dir: string) => Promise<StatfsResult>;
  private readonly minFreeBytes: number;

  constructor(root: string, deps: DiskStorageDeps = {}) {
    this.root = path.resolve(root);
    this.statfs = deps.statfs ?? ((dir) => statfs(dir));
    this.minFreeBytes = deps.minFreeBytes ?? 2 * 1024 ** 3;
  }

  /** Caminho do arquivo da chave, conferido para ficar dentro da raiz. */
  private resolve(key: string): { dir: string; file: string } {
    assertObjectKey(key);
    const file = path.resolve(this.root, key);
    if (!file.startsWith(this.root + path.sep)) throw new StorageError('NOT_FOUND');
    return { dir: path.dirname(file), file };
  }

  /** A pasta do hotel precisa ser uma pasta de verdade (não um link para outro lugar). */
  private async assertRealDir(dir: string): Promise<void> {
    const info = await lstat(dir);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new StorageError('UNAVAILABLE');
  }

  async put(key: string, bytes: Uint8Array): Promise<void> {
    const { dir, file } = this.resolve(key);
    try {
      await mkdir(this.root, { recursive: true });
      const fs = await this.statfs(this.root);
      const free = Number(fs.bavail) * Number(fs.bsize);
      if (free < this.minFreeBytes) throw new StorageError('UNAVAILABLE');
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await this.assertRealDir(dir);
      const tmp = path.join(dir, `.${randomUUID()}.tmp`);
      try {
        const handle = await open(tmp, 'wx', 0o600);
        try {
          await handle.writeFile(bytes);
          await handle.sync();
        } finally {
          await handle.close();
        }
        // `rename` troca a entrada do diretório: se alguém plantou um link no destino, o
        // link é substituído, nunca seguido.
        await rename(tmp, file);
      } catch (error) {
        await unlink(tmp).catch(() => undefined);
        throw error;
      }
    } catch (error) {
      if (error instanceof StorageError) throw error;
      throw new StorageError('UNAVAILABLE');
    }
  }

  async get(key: string): Promise<Uint8Array | null> {
    const { dir, file } = this.resolve(key);
    try {
      await this.assertRealDir(dir);
      const info = await lstat(file);
      if (!info.isFile() || info.isSymbolicLink()) throw new StorageError('UNAVAILABLE');
      const handle = await open(file, constants.O_RDONLY | NOFOLLOW);
      try {
        return new Uint8Array(await handle.readFile());
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (error instanceof StorageError) throw error;
      if (errno(error) === 'ENOENT') return null;
      throw new StorageError('UNAVAILABLE');
    }
  }

  async delete(key: string): Promise<void> {
    const { file } = this.resolve(key);
    try {
      // `unlink` remove a própria entrada (um link plantado some sem tocar no alvo).
      await unlink(file);
    } catch (error) {
      if (errno(error) === 'ENOENT') return;
      throw new StorageError('UNAVAILABLE');
    }
  }

  async check(): Promise<void> {
    try {
      await mkdir(this.root, { recursive: true });
      const probe = path.join(this.root, `.check-${randomUUID()}`);
      const handle = await open(probe, 'wx', 0o600);
      await handle.close();
      await unlink(probe);
    } catch {
      throw new StorageError('UNAVAILABLE');
    }
  }

  /**
   * Todas as chaves gravadas, com a data de modificação (para o expurgo de órfãos). Ignora
   * temporários, links e qualquer nome fora do formato de chave.
   */
  async *listKeys(): AsyncIterable<{ key: string; mtime: Date }> {
    let tenants;
    try {
      tenants = await readdir(this.root, { withFileTypes: true });
    } catch (error) {
      if (errno(error) === 'ENOENT') return;
      throw new StorageError('UNAVAILABLE');
    }
    for (const tenant of tenants) {
      if (!tenant.isDirectory() || !isStrictUuid(tenant.name)) continue;
      const dir = path.join(this.root, tenant.name);
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (error) {
        if (errno(error) === 'ENOENT') continue;
        throw new StorageError('UNAVAILABLE');
      }
      for (const entry of entries) {
        if (!entry.isFile() || !isStrictUuid(entry.name)) continue;
        try {
          const info = await lstat(path.join(dir, entry.name));
          yield { key: `${tenant.name}/${entry.name}`, mtime: info.mtime };
        } catch (error) {
          if (errno(error) === 'ENOENT') continue;
          throw new StorageError('UNAVAILABLE');
        }
      }
    }
  }
}
