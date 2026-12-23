/**
 * Consumos na conta da estadia (`folio_item`): frigobar, refeição, lavanderia. Entram no
 * saldo pela regra única (`balance.ts`). Itens nunca são apagados, só estornados, com motivo.
 *
 * - Lançar: `frontdesk.operate`, só em reserva `CONFIRMED` ou `CHECKED_IN`.
 * - Estornar: `reservations.write`, com motivo; estornar de novo é recusado.
 *
 * O audit leva só valores e ids: descrição e motivo são texto livre e ficam na linha do item.
 */
import { z } from 'zod';

import type { ReservationStatus } from '@/generated/prisma/enums';
import { recordAudit } from '@/modules/audit/audit';
import { assertCanSettleReservation } from '@/modules/billing/gates';
import { NotFoundError } from '@/server/auth/errors';
import { requireMembership } from '@/server/auth/session';
import { withTenant, type TenantTx } from '@/server/db/tenant';

import { syncPendingBalance } from './balance';
import { InvalidTransitionError, lockReservation, mapped } from './shared';

/** Status em que a recepção lança consumo. */
export const CHARGEABLE: readonly ReservationStatus[] = ['CONFIRMED', 'CHECKED_IN'];

export const MAX_QUANTITY = 99;
/** R$ 100.000,00 por unidade: acima disso é engano de digitação. */
export const MAX_UNIT_PRICE = 10_000_000;

const addInput = z.object({
  reservationId: z.uuid(),
  stayId: z.uuid().optional(),
  description: z.string().trim().min(1).max(80),
  quantity: z.number().int().min(1).max(MAX_QUANTITY),
  /** Centavos. */
  unitPrice: z.number().int().min(1).max(MAX_UNIT_PRICE),
});

const voidInput = z.object({
  itemId: z.uuid(),
  reason: z.string().trim().min(3).max(200),
});

export type AddFolioItemInput = z.input<typeof addInput>;
export type VoidFolioItemInput = z.input<typeof voidInput>;

export interface ChargeOptions {
  /** Relógio injetável (instante do estorno). */
  now?: () => Date;
}

/**
 * Lança um consumo na conta. `amount = quantity × unitPrice`, calculado aqui (o que o cliente
 * mandar fica de fora). `stayId`, se vier, precisa ser uma estadia desta reserva.
 */
export async function addFolioItem(
  headers: Headers,
  tenantSlug: string,
  rawInput: AddFolioItemInput,
): Promise<{ itemId: string }> {
  // Passa no suspenso: o hóspede hospedado precisa sair e acertar a conta (D4).
  const { userId, tenantId } = await requireMembership(headers, tenantSlug, 'frontdesk.operate', {
    allowWhenSuspended: true,
  });
  const input = addInput.parse(rawInput);
  return mapped(() =>
    withTenant(tenantId, async (tx) => {
      // FOR UPDATE: lançamento e check-out da mesma reserva se enfileiram.
      const reservation = await lockReservation(tx, tenantId, input.reservationId);
      await assertCanSettleReservation(tx, tenantId, reservation.status);
      if (!CHARGEABLE.includes(reservation.status)) {
        throw new InvalidTransitionError(
          reservation.status,
          null,
          'Só dá para lançar consumo em reserva confirmada ou em hospedagem.',
        );
      }
      if (input.stayId) {
        const stay = await tx.stay.findFirst({
          where: { id: input.stayId, tenantId, reservationId: input.reservationId },
          select: { id: true },
        });
        if (!stay) throw new NotFoundError();
      }
      const amount = input.quantity * input.unitPrice;
      const item = await tx.folioItem.create({
        data: {
          tenantId,
          reservationId: input.reservationId,
          stayId: input.stayId ?? null,
          description: input.description,
          quantity: input.quantity,
          unitPrice: input.unitPrice,
          amount,
          createdBy: userId,
        },
        select: { id: true },
      });
      await syncPendingBalance(tx, tenantId, input.reservationId);
      await recordAudit(tx, {
        actorUserId: userId,
        action: 'folio.item_added',
        entity: 'folio_item',
        entityId: item.id,
        metadata: {
          reservationId: input.reservationId,
          code: reservation.code,
          quantity: input.quantity,
          unitPrice: input.unitPrice,
          amount,
        },
      });
      return { itemId: item.id };
    }),
  );
}

/** Estorna um consumo (o item fica, marcado). Já estornado → `InvalidTransitionError`. */
export async function voidFolioItem(
  headers: Headers,
  tenantSlug: string,
  rawInput: VoidFolioItemInput,
  options: ChargeOptions = {},
): Promise<void> {
  // Passa no suspenso: o hóspede hospedado precisa sair e acertar a conta (D4).
  const { userId, tenantId } = await requireMembership(headers, tenantSlug, 'reservations.write', {
    allowWhenSuspended: true,
  });
  const input = voidInput.parse(rawInput);
  const now = (options.now ?? (() => new Date()))();
  await mapped(() =>
    withTenant(tenantId, async (tx) => {
      const item = await tx.folioItem.findFirst({
        where: { id: input.itemId, tenantId },
        select: { reservationId: true, amount: true },
      });
      if (!item) throw new NotFoundError();
      // Mesma trava do lançamento e do check-out: o saldo muda com a reserva travada.
      const reservation = await lockReservation(tx, tenantId, item.reservationId);
      await assertCanSettleReservation(tx, tenantId, reservation.status);
      // Condicional no `voidedAt`: dois estornos simultâneos, só um grava.
      const { count } = await tx.folioItem.updateMany({
        where: { id: input.itemId, tenantId, voidedAt: null },
        data: { voidedAt: now, voidedBy: userId, voidReason: input.reason },
      });
      if (count === 0) {
        throw new InvalidTransitionError(
          reservation.status,
          null,
          'Este consumo já foi estornado.',
        );
      }
      await syncPendingBalance(tx, tenantId, item.reservationId);
      await recordAudit(tx, {
        actorUserId: userId,
        action: 'folio.item_voided',
        entity: 'folio_item',
        entityId: input.itemId,
        metadata: {
          reservationId: item.reservationId,
          code: reservation.code,
          amount: item.amount,
        },
      });
    }),
  );
}

/** Últimas 10 descrições distintas lançadas no hotel (sem as estornadas), a mais recente primeiro. */
export async function recentChargeDescriptions(tx: TenantTx, tenantId: string): Promise<string[]> {
  const groups = await tx.folioItem.groupBy({
    by: ['description'],
    where: { tenantId, voidedAt: null },
    _max: { createdAt: true },
    orderBy: { _max: { createdAt: 'desc' } },
    take: 10,
  });
  return groups.map((g) => g.description);
}
