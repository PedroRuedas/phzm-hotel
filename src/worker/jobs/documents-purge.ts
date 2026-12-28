import { ownerQuery, type OwnerQuery } from '@/server/db/owner';
import { withTenant } from '@/server/db/tenant';
import { DiskStorage } from '@/server/storage/disk-storage';
import { getStorage } from '@/server/storage/get-storage';
import { StorageError, type ObjectStorage } from '@/server/storage/storage';

import type { JobDeps } from '../boss';

/** Documentos por passada e por hotel (o resto fica para os próximos 15 minutos). */
const BATCH = 500;
/** Arquivo sem linha mais novo que isso pode ser um upload cuja linha ainda não foi gravada. */
const STRAY_AGE_MS = 60 * 60 * 1000;
/** Os parâmetros cifrados de uma mensagem encerrada ficam 30 dias (para reenvio e suporte). */
const PARAMS_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const FINAL_STATUSES = ['SENT', 'DELIVERED', 'READ', 'FAILED', 'CANCELLED'] as const;

export type DocumentsPurgeResult = {
  orphaned: number;
  purged: number;
  strays: number;
  paramsCleared: number;
};

/** Só o código, nunca a chave, o caminho ou a mensagem crua. */
function codeOf(error: unknown): string {
  return error instanceof StorageError ? `STORAGE_${error.code}` : 'UNEXPECTED';
}

/**
 * Documentos soltos do pré-check-in (sem hóspede) que viraram órfãos (§5.1.2): o pré-check-in
 * foi enviado (o slot não foi usado), venceu, foi apagado ou teve o link reemitido (o prefixo
 * do token do upload não é mais o do link atual).
 */
async function markOrphans(tenantId: string, now: Date): Promise<number> {
  return withTenant(
    tenantId,
    (tx) => tx.$executeRaw`
      update guest_document d
         set deleted_at = ${now}, delete_reason = 'ORPHAN'::document_delete_reason
       where d.tenant_id = ${tenantId}::uuid
         and d.guest_id is null
         and d.deleted_at is null
         and (d.pre_checkin_id is null
              or exists (
                select 1 from pre_checkin p
                 where p.tenant_id = d.tenant_id
                   and p.id = d.pre_checkin_id
                   and (p.submitted_at is not null
                        or p.expires_at < ${now}
                        or left(p.token_hash, 16) is distinct from d.upload_token_prefix)))`,
  );
}

/**
 * Apaga do storage os arquivos dos documentos marcados como apagados e ainda não expurgados, e
 * marca `purgedAt` (limpando a chave e o sha256: a linha fica como registro de que existiu). A
 * chamada ao storage (HTTP no S3) roda fora de transação; o que falhar fica para a próxima.
 */
async function purgeDeleted(tenantId: string, storage: ObjectStorage, now: Date): Promise<number> {
  const docs = await withTenant(tenantId, (tx) =>
    tx.guestDocument.findMany({
      where: { tenantId, deletedAt: { not: null }, purgedAt: null },
      orderBy: { deletedAt: 'asc' },
      take: BATCH,
      select: { id: true, storageKey: true },
    }),
  );
  const done: string[] = [];
  for (const doc of docs) {
    // A chave é sempre `<tenantId>/<documentId>`: nunca apaga arquivo de outro hotel.
    if (doc.storageKey && doc.storageKey.startsWith(`${tenantId}/`)) {
      try {
        await storage.delete(doc.storageKey);
      } catch (error) {
        console.error(
          JSON.stringify({ event: 'documents.purge_failed', tenantId, code: codeOf(error) }),
        );
        continue;
      }
    }
    done.push(doc.id);
  }
  if (done.length === 0) return 0;
  const updated = await withTenant(tenantId, (tx) =>
    tx.guestDocument.updateMany({
      where: { tenantId, id: { in: done }, purgedAt: null },
      data: { purgedAt: now, storageKey: null, sha256: null },
    }),
  );
  return updated.count;
}

/** Limpa os parâmetros cifrados das mensagens encerradas há mais de 30 dias. */
async function clearOldParams(tenantId: string, now: Date): Promise<number> {
  const cutoff = new Date(now.getTime() - PARAMS_AGE_MS);
  const updated = await withTenant(tenantId, (tx) =>
    tx.messageLog.updateMany({
      where: {
        tenantId,
        paramsEnc: { not: null },
        status: { in: [...FINAL_STATUSES] },
        createdAt: { lt: cutoff },
      },
      data: { paramsEnc: null },
    }),
  );
  return updated.count;
}

/**
 * Só no disco: arquivos sem linha em `guest_document` e com mais de 1 h (um `put` cuja
 * transação recusou ou falhou). Só olha as pastas dos hotéis descobertos.
 */
async function deleteStrays(
  storage: DiskStorage,
  tenantIds: ReadonlySet<string>,
  now: Date,
): Promise<number> {
  const old = new Map<string, string[]>();
  for await (const { key, mtime } of storage.listKeys()) {
    if (now.getTime() - mtime.getTime() <= STRAY_AGE_MS) continue;
    const tenantId = key.slice(0, key.indexOf('/'));
    if (!tenantIds.has(tenantId)) continue;
    const keys = old.get(tenantId) ?? [];
    keys.push(key);
    old.set(tenantId, keys);
  }
  let deleted = 0;
  for (const [tenantId, keys] of old) {
    for (let i = 0; i < keys.length; i += BATCH) {
      const chunk = keys.slice(i, i + BATCH);
      const known = await withTenant(tenantId, (tx) =>
        tx.guestDocument.findMany({
          where: { tenantId, storageKey: { in: chunk } },
          select: { storageKey: true },
        }),
      );
      const kept = new Set(known.map((row) => row.storageKey));
      for (const key of chunk) {
        if (kept.has(key)) continue;
        await storage.delete(key);
        deleted += 1;
      }
    }
  }
  return deleted;
}

/**
 * `documents.purge` (a cada 15 min, §5.6): marca `ORPHAN` os documentos soltos que viraram
 * órfãos, apaga do storage os arquivos dos documentos apagados, apaga no disco os arquivos sem
 * linha com mais de 1 h e limpa os parâmetros das mensagens encerradas há mais de 30 dias. Sem
 * storage configurado, só a parte das mensagens roda. A conexão owner só descobre os hotéis;
 * todo o resto roda em `withTenant`. Erro num hotel vai para o log (só o código) e não para os
 * outros; nunca relança.
 */
export async function runDocumentsPurge(
  deps: JobDeps,
  ownerDb: OwnerQuery = ownerQuery(),
): Promise<DocumentsPurgeResult> {
  const storage = deps.storage === undefined ? getStorage() : deps.storage;
  const now = deps.now();
  const result: DocumentsPurgeResult = { orphaned: 0, purged: 0, strays: 0, paramsCleared: 0 };
  const { rows } = await ownerDb.query<{ id: string }>('select id from tenant order by id');
  const tenantIds = rows.map((row) => row.id);
  for (const tenantId of tenantIds) {
    try {
      if (storage) {
        result.orphaned += await markOrphans(tenantId, now);
        result.purged += await purgeDeleted(tenantId, storage, now);
      }
      result.paramsCleared += await clearOldParams(tenantId, now);
    } catch (error) {
      console.error(
        JSON.stringify({ event: 'documents.purge_failed', tenantId, code: codeOf(error) }),
      );
    }
  }
  if (storage instanceof DiskStorage) {
    try {
      result.strays += await deleteStrays(storage, new Set(tenantIds), now);
    } catch (error) {
      console.error(JSON.stringify({ event: 'documents.strays_failed', code: codeOf(error) }));
    }
  }
  return result;
}
