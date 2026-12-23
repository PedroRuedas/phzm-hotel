/**
 * Sincronização de um calendário externo (spec da Fase 4, objetivos 2 e 3; D10).
 *
 * 1. Lê o calendário e o fuso do hotel numa transação curta.
 * 2. Baixa e interpreta FORA de transação. Falha (rede, HTTP, formato): grava `lastError` e
 *    não mexe em bloqueio nenhum. Um calendário vazio por erro do provedor nunca libera noites.
 * 3. Numa transação, com o quarto travado, faz o diff pelo `UID`:
 *    - novo: cria o bloqueio `EXTERNAL` e a ocupação num savepoint;
 *    - datas mudaram: move o bloqueio (`reshape`);
 *    - sumiu ou `CANCELLED`: remove o bloqueio (só os que ainda não terminaram).
 *    Noite já ocupada aqui: o banco recusa, fica um `SyncConflict` aberto e um alerta. Nada
 *    local é apagado, movido ou cancelado. A próxima sincronização tenta de novo e fecha o
 *    conflito quando entra (`SYNCED`) ou quando o evento some (`EVENT_REMOVED`).
 */
import { z } from 'zod';

import { fromDbDate, toDbDate, todayIn, type LocalDate } from '@/lib/dates';
import { recordAudit } from '@/modules/audit/audit';
import { enforceLimit } from '@/modules/booking/public-search';
import {
  RoomInactiveError,
  RoomUnavailableError,
  inSavepoint,
  lockRooms,
  occupy,
  reshape,
} from '@/modules/reservations/occupancy';
import { NotFoundError } from '@/server/auth/errors';
import { requireMembership } from '@/server/auth/session';
import { withTenant, type TenantTx } from '@/server/db/tenant';
import { openSecret } from '@/server/security/secrets';

import { IcalFetchError, fetchIcal } from './fetch';
import { IcalParseError, parseIcal, type IcalEvent } from './parse';

export interface SyncDeps {
  now?: () => Date;
  /** Baixa o calendário (padrão: `fetchIcal`, com a proteção contra SSRF). */
  fetch?: (url: string) => Promise<string>;
}

export interface FeedSyncResult {
  ok: boolean;
  created: number;
  updated: number;
  removed: number;
  conflicts: number;
  error?: string;
}

const EMPTY = { created: 0, updated: 0, removed: 0, conflicts: 0 };

/** "Sincronizar agora": no máximo uma vez por minuto por calendário. */
const SYNC_NOW_LIMIT = 1;
const SYNC_NOW_WINDOW_SECONDS = 60;

interface FeedRow {
  roomId: string;
  urlEnc: string;
  timezone: string;
}

async function loadFeed(tenantId: string, feedId: string): Promise<FeedRow | null> {
  return withTenant(tenantId, async (tx) => {
    const feed = await tx.icalFeed.findFirst({
      where: { tenantId, id: feedId },
      select: { roomId: true, urlEnc: true, tenant: { select: { timezone: true } } },
    });
    return feed
      ? { roomId: feed.roomId, urlEnc: feed.urlEnc, timezone: feed.tenant.timezone }
      : null;
  });
}

function isUnavailable(error: unknown): boolean {
  return error instanceof RoomUnavailableError || error instanceof RoomInactiveError;
}

/** Estadia local ativa que divide noites com o evento, para o alerta apontar a reserva. */
async function conflictingStay(
  tx: TenantTx,
  tenantId: string,
  roomId: string,
  event: IcalEvent,
): Promise<string | null> {
  const row = await tx.roomOccupancy.findFirst({
    where: {
      tenantId,
      roomId,
      active: true,
      kind: 'STAY',
      startDate: { lt: toDbDate(event.endDate) },
      endDate: { gt: toDbDate(event.startDate) },
    },
    orderBy: { startDate: 'asc' },
    select: { stayId: true },
  });
  return row?.stayId ?? null;
}

async function applyDiff(
  tx: TenantTx,
  tenantId: string,
  feedId: string,
  roomId: string,
  events: IcalEvent[],
  today: LocalDate,
  now: Date,
): Promise<Omit<FeedSyncResult, 'ok'>> {
  const result = { ...EMPTY };
  await lockRooms(tx, [roomId]);
  const blocks = await tx.block.findMany({
    where: { tenantId, icalFeedId: feedId },
    select: { id: true, externalUid: true, startDate: true, endDate: true },
  });
  const openConflicts = await tx.syncConflict.findMany({
    where: { tenantId, icalFeedId: feedId, status: 'OPEN' },
    select: { id: true, externalUid: true, startDate: true, endDate: true },
  });
  const blockByUid = new Map(blocks.map((b) => [b.externalUid ?? '', b]));
  const conflictByUid = new Map(openConflicts.map((c) => [c.externalUid, c]));
  const active = events.filter((e) => !e.cancelled);
  const activeUids = new Set(active.map((e) => e.uid));

  async function resolveConflict(uid: string, resolution: 'SYNCED' | 'EVENT_REMOVED') {
    const conflict = conflictByUid.get(uid);
    if (!conflict) return;
    await tx.syncConflict.updateMany({
      where: { tenantId, id: conflict.id, status: 'OPEN' },
      data: { status: 'RESOLVED', resolution, resolvedAt: now },
    });
  }

  async function recordConflict(event: IcalEvent) {
    result.conflicts += 1;
    const stayId = await conflictingStay(tx, tenantId, roomId, event);
    const data = {
      startDate: toDbDate(event.startDate),
      endDate: toDbDate(event.endDate),
      conflictingStayId: stayId,
    };
    const existing = conflictByUid.get(event.uid);
    if (existing) {
      await tx.syncConflict.updateMany({ where: { tenantId, id: existing.id }, data });
      return;
    }
    const conflict = await tx.syncConflict.create({
      data: { tenantId, icalFeedId: feedId, externalUid: event.uid, ...data },
      select: { id: true },
    });
    console.warn(
      JSON.stringify({ event: 'ical.conflict', tenantId, feedId, conflictId: conflict.id }),
    );
    await recordAudit(tx, {
      actorUserId: null,
      action: 'ical.conflict',
      entity: 'sync_conflict',
      entityId: conflict.id,
      metadata: {
        alert: true,
        feedId,
        roomId,
        externalUid: event.uid,
        startDate: event.startDate,
        endDate: event.endDate,
        conflictingStayId: stayId,
      },
    });
  }

  for (const event of active) {
    const block = blockByUid.get(event.uid);
    try {
      if (!block) {
        await inSavepoint(tx, async () => {
          const created = await tx.block.create({
            data: {
              tenantId,
              roomId,
              kind: 'EXTERNAL',
              startDate: toDbDate(event.startDate),
              endDate: toDbDate(event.endDate),
              externalUid: event.uid,
              icalFeedId: feedId,
            },
            select: { id: true },
          });
          await occupy(tx, {
            tenantId,
            roomId,
            startDate: event.startDate,
            endDate: event.endDate,
            kind: 'BLOCK',
            blockId: created.id,
          });
        });
        result.created += 1;
      } else if (
        fromDbDate(block.startDate) !== event.startDate ||
        fromDbDate(block.endDate) !== event.endDate
      ) {
        await reshape(
          tx,
          { tenantId, blockId: block.id },
          { roomId, startDate: event.startDate, endDate: event.endDate },
        );
        result.updated += 1;
      }
      await resolveConflict(event.uid, 'SYNCED');
    } catch (error) {
      if (!isUnavailable(error)) throw error;
      await recordConflict(event);
    }
  }

  for (const block of blocks) {
    if (activeUids.has(block.externalUid ?? '')) continue;
    // Terminou: fica como histórico do mapa.
    if (fromDbDate(block.endDate) <= today) continue;
    await tx.roomOccupancy.deleteMany({ where: { tenantId, blockId: block.id } });
    await tx.block.deleteMany({ where: { tenantId, id: block.id } });
    result.removed += 1;
  }

  for (const conflict of openConflicts) {
    if (!activeUids.has(conflict.externalUid)) {
      await resolveConflict(conflict.externalUid, 'EVENT_REMOVED');
    }
  }

  await tx.icalFeed.updateMany({
    where: { tenantId, id: feedId },
    data: { lastSyncAt: now, lastSuccessAt: now, lastError: null },
  });
  return result;
}

/**
 * Sincroniza um calendário. Problemas do calendário (rede, HTTP, formato, inexistente) não
 * lançam: voltam como `ok: false` com o código. Só erros inesperados (banco) são relançados.
 */
export async function syncIcalFeed(
  tenantId: string,
  feedId: string,
  deps: SyncDeps = {},
): Promise<FeedSyncResult> {
  const now = (deps.now ?? (() => new Date()))();
  const feed = await loadFeed(tenantId, feedId);
  if (!feed) return { ok: false, ...EMPTY, error: 'NOT_FOUND' };
  const today = todayIn(feed.timezone, now);

  let events: IcalEvent[];
  try {
    const body = await (deps.fetch ?? fetchIcal)(openSecret(feed.urlEnc));
    events = parseIcal(body, { timezone: feed.timezone, today });
  } catch (error) {
    if (!(error instanceof IcalFetchError) && !(error instanceof IcalParseError)) throw error;
    await withTenant(tenantId, (tx) =>
      tx.icalFeed.updateMany({
        where: { tenantId, id: feedId },
        data: { lastSyncAt: now, lastError: error.code },
      }),
    );
    return { ok: false, ...EMPTY, error: error.code };
  }

  const counts = await withTenant(tenantId, (tx) =>
    applyDiff(tx, tenantId, feedId, feed.roomId, events, today, now),
  );
  return { ok: true, ...counts };
}

const feedInput = z.object({ feedId: z.uuid() });

/** Botão "Sincronizar agora" (exige `settings.manage`), no próprio servidor web. */
export async function syncFeedNow(
  headers: Headers,
  slug: string,
  rawInput: z.input<typeof feedInput>,
  deps: SyncDeps = {},
): Promise<FeedSyncResult> {
  const { tenantId } = await requireMembership(headers, slug, 'settings.manage');
  const parsed = feedInput.safeParse(rawInput);
  if (!parsed.success) throw new NotFoundError();
  const { feedId } = parsed.data;
  await enforceLimit(`ical:sync:${tenantId}:${feedId}`, SYNC_NOW_LIMIT, SYNC_NOW_WINDOW_SECONDS);
  const result = await syncIcalFeed(tenantId, feedId, deps);
  if (result.error === 'NOT_FOUND') throw new NotFoundError();
  return result;
}

/**
 * Todos os calendários do hotel, um por vez. Um erro inesperado num calendário não para os
 * outros (vai para `onError`). Devolve quantos foram tratados.
 */
export async function syncTenantFeeds(
  tenantId: string,
  deps: SyncDeps = {},
  onError: (feedId: string) => void = (feedId) => {
    console.error(JSON.stringify({ event: 'ical.sync_failed', tenantId, feedId }));
  },
): Promise<number> {
  const feeds = await withTenant(tenantId, (tx) =>
    tx.icalFeed.findMany({
      where: { tenantId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true },
    }),
  );
  let processed = 0;
  for (const { id } of feeds) {
    try {
      await syncIcalFeed(tenantId, id, deps);
      processed += 1;
    } catch {
      onError(id);
    }
  }
  return processed;
}
