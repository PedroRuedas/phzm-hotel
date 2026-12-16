/**
 * Chegadas e saídas do dia: a mesma regra para a aba "Hoje" (contagens) e os Indicadores
 * (lista com link para a ficha). `today` é a data do hotel no formato do Prisma (`toDbDate`).
 */
import type { Prisma } from '@/generated/prisma/client';

/** Estadias que entram hoje e ainda não fizeram check-in. */
export function arrivalsWhere(tenantId: string, today: Date): Prisma.StayWhereInput {
  return { tenantId, checkIn: today, reservation: { status: { in: ['PENDING', 'CONFIRMED'] } } };
}

/** Estadias que saem hoje e ainda não fizeram check-out. */
export function departuresWhere(tenantId: string, today: Date): Prisma.StayWhereInput {
  return {
    tenantId,
    checkOut: today,
    reservation: { status: { in: ['PENDING', 'CONFIRMED', 'CHECKED_IN'] } },
  };
}
