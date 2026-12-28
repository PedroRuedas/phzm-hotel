import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db } from '@/server/db/client';
import type { OwnerQuery } from '@/server/db/owner';
import { DiskStorage } from '@/server/storage/disk-storage';
import { MemoryStorage } from '@/server/storage/memory-storage';
import { runDocumentsPurge } from '@/worker/jobs/documents-purge';

import { ownerUrl } from '../setup/db';
import { createTenantAsOwner, deleteTenantAsOwner } from '../setup/factories';

const NOW = new Date('2034-03-10T15:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
let owner: pg.Client;
const tenants: string[] = [];
const dirs: string[] = [];

/** Descoberta restrita aos hotéis do teste (os outros arquivos rodam no mesmo banco). */
function only(...tenantIds: string[]): OwnerQuery {
  return {
    async query<R extends Record<string, unknown>>() {
      return { rows: tenantIds.map((id) => ({ id })) as unknown as R[] };
    },
  };
}

async function tenant(): Promise<{ tenantId: string }> {
  const { id: tenantId } = await createTenantAsOwner(owner, {
    slug: `hotel-purge-${randomUUID().slice(0, 8)}`,
  });
  tenants.push(tenantId);
  return { tenantId };
}

/** Reserva crua (hóspede + reserva), sem estadia: o expurgo não olha datas. */
async function reservation(tenantId: string): Promise<{ reservationId: string; guestId: string }> {
  const guestId = randomUUID();
  const reservationId = randomUUID();
  await owner.query(`insert into guest (id, tenant_id, name) values ($1, $2, 'Hóspede')`, [
    guestId,
    tenantId,
  ]);
  await owner.query(
    `insert into reservation (id, tenant_id, code, guest_id, channel, status, total, policy_snapshot)
     values ($1, $2, $3, $4, 'DESK', 'CONFIRMED', 10000, '{}')`,
    [reservationId, tenantId, randomUUID().slice(0, 6).toUpperCase(), guestId],
  );
  return { reservationId, guestId };
}

async function preCheckin(
  tenantId: string,
  reservationId: string,
  opts: { submitted?: boolean; expired?: boolean } = {},
): Promise<{ id: string; tokenHash: string }> {
  const tokenHash = randomBytes(32).toString('hex');
  const { rows } = await owner.query<{ id: string }>(
    `insert into pre_checkin (id, tenant_id, reservation_id, token_hash, expires_at, submitted_at)
     values (gen_random_uuid(), $1, $2, $3, $4, $5) returning id`,
    [
      tenantId,
      reservationId,
      tokenHash,
      new Date(NOW.getTime() + (opts.expired ? -DAY : 3 * DAY)),
      opts.submitted ? NOW : null,
    ],
  );
  return { id: rows[0]!.id, tokenHash };
}

async function doc(
  storage: MemoryStorage | null,
  tenantId: string,
  reservationId: string,
  opts: { guestId?: string; preCheckinId?: string; prefix?: string; deletedAt?: Date } = {},
): Promise<{ id: string; key: string }> {
  const id = randomUUID();
  const key = `${tenantId}/${id}`;
  await owner.query(
    `insert into guest_document
       (id, tenant_id, guest_id, reservation_id, pre_checkin_id, slot, upload_token_prefix, kind,
        storage_key, mime, size_bytes, sha256, consent_version, deleted_at, delete_reason)
     values ($1, $2, $3, $4, $5, $6, $7, 'FRONT', $8, 'image/jpeg', 3, $9, '2026-12-22', $10, $11)`,
    [
      id,
      tenantId,
      opts.guestId ?? null,
      reservationId,
      opts.preCheckinId ?? null,
      opts.guestId ? null : 0,
      opts.prefix ?? null,
      key,
      'f'.repeat(64),
      opts.deletedAt ?? null,
      opts.deletedAt ? 'MANUAL' : null,
    ],
  );
  if (storage) await storage.put(key, new Uint8Array([1, 2, 3]));
  return { id, key };
}

async function docRow(id: string) {
  const { rows } = await owner.query<{
    deleted_at: Date | null;
    delete_reason: string | null;
    purged_at: Date | null;
    storage_key: string | null;
    sha256: string | null;
  }>(
    `select deleted_at, delete_reason, purged_at, storage_key, sha256
       from guest_document where id = $1`,
    [id],
  );
  return rows[0]!;
}

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterAll(async () => {
  for (const id of tenants) await deleteTenantAsOwner(owner, id);
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  await owner.end();
  await db.$disconnect();
});

describe('runDocumentsPurge', () => {
  it('marca ORPHAN a foto solta de pré-check-in enviado, vencido ou de link reemitido; a do link atual fica', async () => {
    const { tenantId } = await tenant();
    const storage = new MemoryStorage();
    const submittedRes = await reservation(tenantId);
    const submitted = await preCheckin(tenantId, submittedRes.reservationId, { submitted: true });
    const ofSubmitted = await doc(storage, tenantId, submittedRes.reservationId, {
      preCheckinId: submitted.id,
      prefix: submitted.tokenHash.slice(0, 16),
    });
    const expiredRes = await reservation(tenantId);
    const expired = await preCheckin(tenantId, expiredRes.reservationId, { expired: true });
    const ofExpired = await doc(storage, tenantId, expiredRes.reservationId, {
      preCheckinId: expired.id,
      prefix: expired.tokenHash.slice(0, 16),
    });
    const openRes = await reservation(tenantId);
    const open = await preCheckin(tenantId, openRes.reservationId);
    const current = await doc(storage, tenantId, openRes.reservationId, {
      preCheckinId: open.id,
      prefix: open.tokenHash.slice(0, 16),
    });
    const oldLink = await doc(storage, tenantId, openRes.reservationId, {
      preCheckinId: open.id,
      prefix: 'b'.repeat(16),
    });
    // Ligada a um hóspede: nunca é órfã.
    const linked = await doc(storage, tenantId, openRes.reservationId, {
      guestId: openRes.guestId,
    });

    const result = await runDocumentsPurge({ now: () => NOW, storage }, only(tenantId));

    expect(result.orphaned).toBe(3);
    expect(result.purged).toBe(3);
    for (const orphan of [ofSubmitted, ofExpired, oldLink]) {
      const row = await docRow(orphan.id);
      expect(row.delete_reason).toBe('ORPHAN');
      expect(row.purged_at?.toISOString()).toBe(NOW.toISOString());
      expect(row.storage_key).toBeNull();
      expect(row.sha256).toBeNull();
      expect(storage.objects.has(orphan.key)).toBe(false);
    }
    for (const kept of [current, linked]) {
      expect((await docRow(kept.id)).deleted_at).toBeNull();
      expect(storage.objects.has(kept.key)).toBe(true);
    }
  });

  it('no disco, apaga o arquivo sem linha com mais de 1 h e deixa o de 10 min e o que tem linha', async () => {
    const { tenantId } = await tenant();
    const root = await mkdtemp(path.join(tmpdir(), 'phzm-purge-'));
    dirs.push(root);
    const storage = new DiskStorage(root, {
      statfs: async () => ({ bavail: 1e12, bsize: 1 }),
    });
    const now = new Date();
    const { reservationId, guestId } = await reservation(tenantId);
    const withRow = await doc(null, tenantId, reservationId, { guestId });
    const stray = `${tenantId}/${randomUUID()}`;
    const fresh = `${tenantId}/${randomUUID()}`;
    for (const key of [withRow.key, stray, fresh]) await storage.put(key, new Uint8Array([9]));
    const twoHoursAgo = new Date(now.getTime() - 2 * 60 * 60 * 1000);
    const tenMinutesAgo = new Date(now.getTime() - 10 * 60 * 1000);
    await utimes(path.join(root, withRow.key), twoHoursAgo, twoHoursAgo);
    await utimes(path.join(root, stray), twoHoursAgo, twoHoursAgo);
    await utimes(path.join(root, fresh), tenMinutesAgo, tenMinutesAgo);

    const result = await runDocumentsPurge({ now: () => now, storage }, only(tenantId));

    expect(result.strays).toBe(1);
    expect(await storage.get(stray)).toBeNull();
    expect(await storage.get(fresh)).not.toBeNull();
    expect(await storage.get(withRow.key)).not.toBeNull();
  });

  it('limpa params_enc das mensagens encerradas há mais de 30 dias; sem storage, não mexe nos documentos', async () => {
    const { tenantId } = await tenant();
    const { reservationId, guestId } = await reservation(tenantId);
    const deleted = await doc(null, tenantId, reservationId, {
      guestId,
      deletedAt: new Date(NOW.getTime() - DAY),
    });
    const old = new Date(NOW.getTime() - 31 * DAY);
    const recent = new Date(NOW.getTime() - 5 * DAY);
    const insert = async (status: string, createdAt: Date) => {
      const { rows } = await owner.query<{ id: string }>(
        `insert into message_log
           (id, tenant_id, reservation_id, guest_id, channel, template, status, idempotency_key,
            params_enc, created_at)
         values (gen_random_uuid(), $1, $2, $3, 'WHATSAPP', 'confirmacao', $4, $5, 'v1.selo', $6)
         returning id`,
        [tenantId, reservationId, guestId, status, randomUUID(), createdAt],
      );
      return rows[0]!.id;
    };
    const oldSent = await insert('SENT', old);
    const oldFailed = await insert('FAILED', old);
    const oldQueued = await insert('QUEUED', old);
    const recentRead = await insert('READ', recent);

    const result = await runDocumentsPurge({ now: () => NOW, storage: null }, only(tenantId));

    expect(result).toEqual({ orphaned: 0, purged: 0, strays: 0, paramsCleared: 2 });
    const { rows } = await owner.query<{ id: string; params_enc: string | null }>(
      'select id, params_enc from message_log where tenant_id = $1',
      [tenantId],
    );
    const params = new Map(rows.map((row) => [row.id, row.params_enc]));
    expect(params.get(oldSent)).toBeNull();
    expect(params.get(oldFailed)).toBeNull();
    expect(params.get(oldQueued)).toBe('v1.selo');
    expect(params.get(recentRead)).toBe('v1.selo');
    expect((await docRow(deleted.id)).purged_at).toBeNull();
  });
});
