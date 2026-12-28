/**
 * Quem é hóspede da reserva (Fase 5B §5.2.1). Única leitura de `reservation_guest` no código:
 * ficha, FNRH, LGPD e mensagens passam por aqui.
 *
 * - `Reservation.guestId` continua sendo o principal. Reserva sem a linha dele (seeds e testes que
 *   inserem `reservation` por SQL cru) ganha o principal com `linkId: null`.
 * - O limite de hóspedes é a soma de `adults + children` das estadias, contando o principal.
 */
import type { TenantTx } from '@/server/db/tenant';

export interface ReservationGuestRow {
  guestId: string;
  isPrimary: boolean;
  guardianGuestId: string | null;
  position: number;
  fnrhHospedeId: string | null;
  fnrhExcludedAt: Date | null;
  fnrhExcludedReason: string | null;
  fnrhCheckedOutAt: Date | null;
  /** Id da linha em `reservation_guest` (null: principal sem a linha). */
  linkId: string | null;
}

/** Os hóspedes da reserva, o principal primeiro e os demais por `position`. Reserva inexistente: []. */
export async function reservationGuests(
  tx: TenantTx,
  tenantId: string,
  reservationId: string,
): Promise<ReservationGuestRow[]> {
  const reservation = await tx.reservation.findFirst({
    where: { tenantId, id: reservationId },
    select: { guestId: true },
  });
  if (!reservation) return [];
  const links = await tx.reservationGuest.findMany({
    where: { tenantId, reservationId },
    orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
    select: {
      id: true,
      guestId: true,
      guardianGuestId: true,
      position: true,
      fnrhHospedeId: true,
      fnrhExcludedAt: true,
      fnrhExcludedReason: true,
      fnrhCheckedOutAt: true,
    },
  });
  const rows: ReservationGuestRow[] = links.map(({ id, ...link }) => ({
    ...link,
    // O principal é sempre o da reserva, mesmo que uma linha diga outra coisa.
    isPrimary: link.guestId === reservation.guestId,
    linkId: id,
  }));
  if (!rows.some((row) => row.isPrimary)) {
    rows.push({
      guestId: reservation.guestId,
      isPrimary: true,
      guardianGuestId: null,
      position: 0,
      fnrhHospedeId: null,
      fnrhExcludedAt: null,
      fnrhExcludedReason: null,
      fnrhCheckedOutAt: null,
      linkId: null,
    });
  }
  return rows.sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.position - b.position);
}

/** Quantas pessoas a reserva comporta: `adults + children` de todas as estadias. */
export async function guestCapacity(
  tx: TenantTx,
  tenantId: string,
  reservationId: string,
): Promise<number> {
  const sum = await tx.stay.aggregate({
    where: { tenantId, reservationId },
    _sum: { adults: true, children: true },
  });
  return (sum._sum.adults ?? 0) + (sum._sum.children ?? 0);
}

export interface GuestReservationLink {
  guestId: string;
  reservationId: string;
}

/**
 * Em que reservas cada hóspede de `guestIds` está: como principal (`Reservation.guestId`) ou como
 * acompanhante (`reservation_guest`). Usado pela LGPD para achar as reservas afetadas e os
 * acompanhantes. Sem repetição; ordem por reserva e hóspede.
 */
export async function guestReservationLinks(
  tx: TenantTx,
  tenantId: string,
  guestIds: readonly string[],
): Promise<GuestReservationLink[]> {
  if (guestIds.length === 0) return [];
  const ids = [...guestIds];
  const primaries = await tx.reservation.findMany({
    where: { tenantId, guestId: { in: ids } },
    select: { id: true, guestId: true },
  });
  const links = await tx.reservationGuest.findMany({
    where: { tenantId, guestId: { in: ids } },
    select: { reservationId: true, guestId: true },
  });
  const seen = new Map<string, GuestReservationLink>();
  for (const row of [
    ...primaries.map((r) => ({ guestId: r.guestId, reservationId: r.id })),
    ...links,
  ]) {
    seen.set(`${row.reservationId}:${row.guestId}`, row);
  }
  return [...seen.values()].sort(
    (a, b) => a.reservationId.localeCompare(b.reservationId) || a.guestId.localeCompare(b.guestId),
  );
}
