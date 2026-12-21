/**
 * Alertas dos calendários externos para a tela "Hoje" (D10): conflitos abertos (o evento
 * externo chocou com uma noite já vendida aqui) e calendários sem sincronizar há mais de 2 h.
 * Só leitura; quem resolve o conflito é a equipe, mexendo na reserva ou no canal.
 */
import type { IcalChannel } from '@/generated/prisma/enums';
import { fromDbDate, type LocalDate } from '@/lib/dates';
import { requireMembership } from '@/server/auth/session';
import { withTenant } from '@/server/db/tenant';

import { isStale } from './feeds';

export interface CalendarAlerts {
  conflicts: Array<{
    id: string;
    roomId: string;
    roomName: string;
    channel: IcalChannel;
    startDate: LocalDate;
    endDate: LocalDate;
    reservationCode: string | null;
  }>;
  stale: Array<{
    feedId: string;
    roomId: string;
    roomName: string;
    channel: IcalChannel;
    lastSuccessAt: Date | null;
  }>;
}

/** Conflitos abertos e calendários parados do hotel (exige `reservations.write`). */
export async function getCalendarAlerts(
  headers: Headers,
  slug: string,
  deps: { now?: () => Date } = {},
): Promise<CalendarAlerts> {
  // Leitura: o painel suspenso fica só para consulta (D4).
  const { tenantId } = await requireMembership(headers, slug, 'reservations.write', {
    allowWhenSuspended: true,
  });
  const now = (deps.now ?? (() => new Date()))();
  return withTenant(tenantId, async (tx) => {
    const [conflicts, feeds] = await Promise.all([
      tx.syncConflict.findMany({
        where: { tenantId, status: 'OPEN' },
        orderBy: [{ startDate: 'asc' }, { createdAt: 'asc' }],
        select: {
          id: true,
          startDate: true,
          endDate: true,
          conflictingStayId: true,
          icalFeed: {
            select: { channel: true, room: { select: { id: true, name: true } } },
          },
        },
      }),
      tx.icalFeed.findMany({
        where: { tenantId, lastSyncAt: { not: null }, room: { active: true } },
        orderBy: [{ room: { name: 'asc' } }, { channel: 'asc' }],
        select: {
          id: true,
          channel: true,
          createdAt: true,
          lastSyncAt: true,
          lastSuccessAt: true,
          room: { select: { id: true, name: true } },
        },
      }),
    ]);
    // `conflictingStayId` não tem FK (é só a referência do alerta): o código vem à parte.
    const stayIds = conflicts.flatMap((c) => (c.conflictingStayId ? [c.conflictingStayId] : []));
    const stays = stayIds.length
      ? await tx.stay.findMany({
          where: { tenantId, id: { in: stayIds } },
          select: { id: true, reservation: { select: { code: true } } },
        })
      : [];
    const codeByStay = new Map(stays.map((s) => [s.id, s.reservation.code]));
    return {
      conflicts: conflicts.map((c) => ({
        id: c.id,
        roomId: c.icalFeed.room.id,
        roomName: c.icalFeed.room.name,
        channel: c.icalFeed.channel,
        startDate: fromDbDate(c.startDate),
        endDate: fromDbDate(c.endDate),
        reservationCode: c.conflictingStayId ? (codeByStay.get(c.conflictingStayId) ?? null) : null,
      })),
      stale: feeds
        .filter((f) => isStale(f, now))
        .map((f) => ({
          feedId: f.id,
          roomId: f.room.id,
          roomName: f.room.name,
          channel: f.channel,
          lastSuccessAt: f.lastSuccessAt,
        })),
    };
  });
}
