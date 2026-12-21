/**
 * Consulta do mapa de reservas (calendário por quarto). Só leitura, no fuso do hotel.
 *
 * Janela `[from, from + days)`, meio-aberta: entra a barra ativa com `start < from + days`
 * e `end > from` (quem sai em `from` fica de fora). A barra mantém as datas reais, sem corte;
 * quem desenha recorta. Consultas constantes, qualquer que seja o número de barras: quartos,
 * ocupações (com estadia → reserva → hóspede, e bloqueio) e um `groupBy` de pagamentos.
 * Retorna só dados simples (datas `LocalDate`), prontos para cruzar para um Client Component.
 */
import { z } from 'zod';

import { addDays, fromDbDate, todayIn, toDbDate, type LocalDate } from '@/lib/dates';
import type {
  BlockKind,
  HousekeepingStatus,
  ReservationChannel,
  ReservationStatus,
} from '@/generated/prisma/enums';
import { NotFoundError } from '@/server/auth/errors';
import { requireMembership } from '@/server/auth/session';
import { withTenant, type TenantTx } from '@/server/db/tenant';

import { reservationBalances } from './balance';
import { localDate } from './shared';

const mapViewInput = z.object({
  from: localDate.optional(),
  days: z.union([z.literal(14), z.literal(30)]),
});

export type MapViewInput = z.input<typeof mapViewInput>;

export interface MapRoom {
  id: string;
  name: string;
  roomTypeId: string;
  roomTypeName: string;
  floor: string | null;
  housekeepingStatus: HousekeepingStatus;
  /** Conflitos abertos dos calendários externos deste quarto (D10). */
  calendarConflicts: number;
}

export interface MapBar {
  occupancyId: string;
  roomId: string;
  startDate: LocalDate;
  endDate: LocalDate;
  kind: 'STAY' | 'BLOCK';
  reservation?: {
    id: string;
    /** A estadia desta barra (é ela que o mapa move). */
    stayId: string;
    code: string;
    guestName: string;
    status: ReservationStatus;
    channel: ReservationChannel;
    /** Centavos: total − pago. */
    balance: number;
  };
  block?: { id: string; kind: BlockKind; reason: string | null };
}

export interface MapView {
  today: LocalDate;
  from: LocalDate;
  days: LocalDate[];
  rooms: MapRoom[];
  bars: MapBar[];
}

/** Reservas que nunca aparecem no mapa, mesmo que a ocupação tenha ficado ativa por engano. */
const HIDDEN_STATUSES: ReservationStatus[] = ['CANCELLED', 'EXPIRED'];

/**
 * Monta o mapa dentro de uma transação de tenant já aberta. `from` e `now` chegam resolvidos
 * (o fuso é do hotel); exportada para o teste de contagem de consultas.
 */
export async function loadMapView(
  tx: TenantTx,
  tenantId: string,
  opts: { from?: LocalDate; days: 14 | 30; timezone: string; now: Date },
): Promise<MapView> {
  const today = todayIn(opts.timezone, opts.now);
  const from = opts.from ?? today;
  const end = addDays(from, opts.days);
  const days = Array.from({ length: opts.days }, (_, i) => addDays(from, i));

  const roomRows = await tx.room.findMany({
    where: { tenantId, active: true },
    select: {
      id: true,
      name: true,
      roomTypeId: true,
      floor: true,
      housekeepingStatus: true,
      roomType: { select: { name: true } },
      // Conflitos abertos por calendário, na mesma consulta dos quartos (o teste conta).
      icalFeeds: { select: { _count: { select: { conflicts: { where: { status: 'OPEN' } } } } } },
    },
    orderBy: [
      { roomType: { name: 'asc' } },
      { roomTypeId: 'asc' },
      { sortOrder: 'asc' },
      { name: 'asc' },
    ],
  });

  const occupancies = await tx.roomOccupancy.findMany({
    where: {
      tenantId,
      active: true,
      room: { active: true },
      startDate: { lt: toDbDate(end) },
      endDate: { gt: toDbDate(from) },
      // Estadia de reserva cancelada/expirada some; bloqueio (sem `stay`) segue.
      NOT: { stay: { reservation: { status: { in: HIDDEN_STATUSES } } } },
    },
    select: {
      id: true,
      roomId: true,
      startDate: true,
      endDate: true,
      kind: true,
      block: { select: { id: true, kind: true, reason: true } },
      stay: {
        select: {
          id: true,
          reservation: {
            select: {
              id: true,
              code: true,
              status: true,
              channel: true,
              total: true,
              guest: { select: { name: true } },
            },
          },
        },
      },
    },
    orderBy: [{ startDate: 'asc' }, { id: 'asc' }],
  });

  const reservations = new Map<string, { id: string; total: number }>();
  for (const o of occupancies) {
    const r = o.stay?.reservation;
    if (r) reservations.set(r.id, { id: r.id, total: r.total });
  }
  const balances = await reservationBalances(tx, tenantId, [...reservations.values()]);

  const bars: MapBar[] = occupancies.map((o) => {
    const bar: MapBar = {
      occupancyId: o.id,
      roomId: o.roomId,
      startDate: fromDbDate(o.startDate),
      endDate: fromDbDate(o.endDate),
      kind: o.kind,
    };
    const r = o.stay?.reservation;
    if (o.kind === 'STAY' && o.stay && r) {
      bar.reservation = {
        id: r.id,
        stayId: o.stay.id,
        code: r.code,
        guestName: r.guest.name,
        status: r.status,
        channel: r.channel,
        balance: balances.get(r.id)?.balance ?? r.total,
      };
    }
    if (o.kind === 'BLOCK' && o.block) {
      bar.block = { id: o.block.id, kind: o.block.kind, reason: o.block.reason };
    }
    return bar;
  });

  return {
    today,
    from,
    days,
    rooms: roomRows.map((r) => ({
      id: r.id,
      name: r.name,
      roomTypeId: r.roomTypeId,
      roomTypeName: r.roomType.name,
      floor: r.floor,
      housekeepingStatus: r.housekeepingStatus,
      calendarConflicts: r.icalFeeds.reduce((n, f) => n + f._count.conflicts, 0),
    })),
    bars,
  };
}

/**
 * Mapa do hotel (exige `frontdesk.operate`). `from` padrão = hoje no fuso do hotel;
 * `days` só 14 ou 30. `deps.now` existe para o teste fixar o relógio.
 */
export async function getMapView(
  headers: Headers,
  tenantSlug: string,
  rawInput: MapViewInput,
  deps: { now?: () => Date } = {},
): Promise<MapView> {
  // Leitura: o painel suspenso fica só para consulta (D4).
  const { tenantId } = await requireMembership(headers, tenantSlug, 'frontdesk.operate', {
    allowWhenSuspended: true,
  });
  const input = mapViewInput.parse(rawInput);
  const now = (deps.now ?? (() => new Date()))();
  return withTenant(tenantId, async (tx) => {
    const tenant = await tx.tenant.findFirst({
      where: { id: tenantId },
      select: { timezone: true },
    });
    if (!tenant) throw new NotFoundError();
    return loadMapView(tx, tenantId, {
      from: input.from,
      days: input.days,
      timezone: tenant.timezone,
      now,
    });
  });
}
