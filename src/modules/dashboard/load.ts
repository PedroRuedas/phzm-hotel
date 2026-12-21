/**
 * Leitura do banco para os Indicadores (`finance.view`). Monta o `KpiDataset` que
 * `computeKpis` calcula; nada de fórmula aqui.
 *
 * - Noites de diária: noites do `Stay.priceBreakdown` (pelo leitor único `nightsOf`) com data
 *   no período, de reservas `CONFIRMED`, `CHECKED_IN` ou `CHECKED_OUT`; `NO_SHOW` só com
 *   pagamento retido (pago > 0, pela regra de `paidByReservation`). Toda noite do snapshot
 *   é receita (competência), inclusive as cobradas e não usadas numa saída antecipada.
 * - Vendida (`sold`) é só a noite em que o quarto ficou com o hóspede: dentro das datas
 *   atuais da estadia (`checkOut` encurtado na saída antecipada) e com a ocupação ativa
 *   (estadia liberada inteira não vende noite). O `NO_SHOW` retido conta como vendido pela
 *   spec, mesmo com a ocupação liberada.
 * - Bloqueios: noites de `Block` dentro do período, em quartos ativos (manutenção tira das
 *   disponíveis; externo conta na ocupação, sem receita).
 * - Consumos e caixa: pelo instante (`createdAt`, `approvedAt`) entre a meia-noite de `from`
 *   e a de `to` no fuso do hotel.
 */
import { z } from 'zod';

import type { ReservationChannel } from '@/generated/prisma/enums';
import {
  addDays,
  diffDays,
  eachNight,
  fromDbDate,
  type LocalDate,
  startOfDayIn,
  todayIn,
  toDbDate,
} from '@/lib/dates';
import { paidByReservation } from '@/modules/reservations/balance';
import { nightsOf } from '@/modules/reservations/price-breakdown';
import { localDate } from '@/modules/reservations/shared';
import { arrivalsWhere, departuresWhere } from '@/modules/reservations/today';
import { NotFoundError } from '@/server/auth/errors';
import { requireMembership } from '@/server/auth/session';
import { type TenantTx, withTenant } from '@/server/db/tenant';

import { type KpiDataset, MAX_PERIOD_DAYS } from './kpis';

export const kpiPeriod = z
  .object({ from: localDate, to: localDate })
  .refine((p) => p.to > p.from, { message: 'O fim do período precisa ser depois do início.' })
  .refine((p) => diffDays(p.from, p.to) <= MAX_PERIOD_DAYS, {
    message: `O período pode ter no máximo ${MAX_PERIOD_DAYS} dias.`,
  });

const SOLD_STATUSES = ['CONFIRMED', 'CHECKED_IN', 'CHECKED_OUT'] as const;

async function timezoneOf(tx: TenantTx, tenantId: string): Promise<string> {
  const tenant = await tx.tenant.findUnique({
    where: { id: tenantId },
    select: { timezone: true },
  });
  if (!tenant) throw new NotFoundError();
  return tenant.timezone;
}

export async function loadKpiDataset(
  headers: Headers,
  tenantSlug: string,
  rawPeriod: { from: string; to: string },
  now: Date,
): Promise<KpiDataset> {
  // Leitura: o painel suspenso fica só para consulta (D4).
  const { tenantId } = await requireMembership(headers, tenantSlug, 'finance.view', {
    allowWhenSuspended: true,
  });
  const { from, to } = kpiPeriod.parse(rawPeriod);
  // O período chega resolvido (`resolvePeriod`, com o "hoje" do hotel); `now` fica na
  // assinatura como nos outros carregadores, sem uso aqui.
  void now;
  const inPeriod = (date: LocalDate) => date >= from && date < to;

  return withTenant(tenantId, async (tx) => {
    const timezone = await timezoneOf(tx, tenantId);
    const start = startOfDayIn(timezone, from);
    const end = startOfDayIn(timezone, to);
    // Em sequência: a transação usa uma conexão só.
    const activeRooms = await tx.room.count({ where: { tenantId, active: true } });
    const blocks = await tx.block.findMany({
      where: {
        tenantId,
        startDate: { lt: toDbDate(to) },
        endDate: { gt: toDbDate(from) },
        room: { active: true },
      },
      select: { kind: true, startDate: true, endDate: true },
    });
    const stays = await tx.stay.findMany({
      where: {
        tenantId,
        checkIn: { lt: toDbDate(to) },
        // A saída antecipada encurta o `checkOut`, mas as noites cobradas continuam no
        // snapshot: busca também as estadias que entraram até 366 dias antes do período.
        OR: [
          { checkOut: { gt: toDbDate(from) } },
          { checkIn: { gte: toDbDate(addDays(from, -MAX_PERIOD_DAYS)) } },
        ],
        reservation: { status: { in: [...SOLD_STATUSES, 'NO_SHOW'] } },
      },
      select: {
        reservationId: true,
        checkIn: true,
        checkOut: true,
        priceBreakdown: true,
        occupancies: { select: { active: true } },
        reservation: { select: { channel: true, status: true } },
      },
    });
    const noShowIds = [
      ...new Set(
        stays.filter((s) => s.reservation.status === 'NO_SHOW').map((s) => s.reservationId),
      ),
    ];
    const paid = await paidByReservation(tx, tenantId, noShowIds);
    const items = await tx.folioItem.findMany({
      where: { tenantId, voidedAt: null, createdAt: { gte: start, lt: end } },
      select: { amount: true, createdAt: true },
    });
    const payments = await tx.payment.findMany({
      where: { tenantId, status: 'APPROVED', approvedAt: { gte: start, lt: end } },
      select: { amount: true, kind: true },
    });

    const byDay = new Map<LocalDate, { date: LocalDate; maintenance: number; external: number }>();
    let maintenanceNights = 0;
    let externalNights = 0;
    for (const b of blocks) {
      for (const date of eachNight(fromDbDate(b.startDate), fromDbDate(b.endDate))) {
        if (!inPeriod(date)) continue;
        const day = byDay.get(date) ?? { date, maintenance: 0, external: 0 };
        if (b.kind === 'MAINTENANCE') {
          day.maintenance += 1;
          maintenanceNights += 1;
        } else {
          day.external += 1;
          externalNights += 1;
        }
        byDay.set(date, day);
      }
    }

    const roomNights: KpiDataset['roomNights'] = [];
    for (const s of stays) {
      const noShow = s.reservation.status === 'NO_SHOW';
      if (noShow && (paid.get(s.reservationId) ?? 0) <= 0) continue;
      const channel: ReservationChannel = s.reservation.channel;
      const stayIn = fromDbDate(s.checkIn);
      const stayOut = fromDbDate(s.checkOut);
      const released = s.occupancies.length > 0 && s.occupancies.every((o) => !o.active);
      for (const n of nightsOf(s.priceBreakdown)) {
        if (!inPeriod(n.date)) continue;
        const stayed = n.date >= stayIn && n.date < stayOut;
        roomNights.push({
          date: n.date,
          amount: n.total,
          channel,
          reservationId: s.reservationId,
          sold: stayed && (noShow || !released),
        });
      }
    }

    return {
      from,
      to,
      activeRooms,
      maintenanceNights,
      externalNights,
      roomNights,
      extras: items.map((i) => ({ date: todayIn(timezone, i.createdAt), amount: i.amount })),
      cash: payments.map((p) => ({ amount: p.amount, isRefund: p.kind === 'REFUND' })),
      byDay: [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date)),
    };
  });
}

export interface TodayMovement {
  code: string;
  guestName: string;
  roomName: string;
}

/** Chegadas e saídas de hoje (a mesma regra da aba "Hoje"), com o código para a ficha. */
export async function loadTodayMovements(
  headers: Headers,
  tenantSlug: string,
  now: Date,
): Promise<{ today: LocalDate; arrivals: TodayMovement[]; departures: TodayMovement[] }> {
  // Leitura: o painel suspenso fica só para consulta (D4).
  const { tenantId } = await requireMembership(headers, tenantSlug, 'finance.view', {
    allowWhenSuspended: true,
  });
  return withTenant(tenantId, async (tx) => {
    const today = todayIn(await timezoneOf(tx, tenantId), now);
    const select = {
      room: { select: { name: true } },
      reservation: { select: { code: true, guest: { select: { name: true } } } },
    } as const;
    const orderBy = [{ room: { sortOrder: 'asc' as const } }, { room: { name: 'asc' as const } }];
    const arrivals = await tx.stay.findMany({
      where: arrivalsWhere(tenantId, toDbDate(today)),
      select,
      orderBy,
    });
    const departures = await tx.stay.findMany({
      where: departuresWhere(tenantId, toDbDate(today)),
      select,
      orderBy,
    });
    const toMovement = (s: (typeof arrivals)[number]): TodayMovement => ({
      code: s.reservation.code,
      guestName: s.reservation.guest.name,
      roomName: s.room.name,
    });
    return { today, arrivals: arrivals.map(toMovement), departures: departures.map(toMovement) };
  });
}
