/**
 * Acompanhantes da reserva (Fase 5B §5.2.1), pela recepção (`frontdesk.operate`, passa com o
 * hotel suspenso como a ficha).
 *
 * - O limite é `guestCapacity` (adultos + crianças das estadias, contando o principal).
 * - Remover só antes de qualquer envio daquele hóspede à FNRH. O acompanhante removido não é
 *   hóspede de nenhuma outra reserva: os dados dele são limpos (`clearGuestPersonalData`), os
 *   documentos vão para o expurgo (`MANUAL`) e os dados sensíveis são apagados.
 * - Audit `guest.companion_added` / `guest.companion_removed` só com o id do hóspede.
 * - Adicionar e remover recalculam os envios à FNRH (`reconcileFnrh`); o removido leva junto as
 *   linhas dele que ainda não foram ao governo.
 */
import { z } from 'zod';

import { recordAudit } from '@/modules/audit/audit';
import { reconcileFnrh } from '@/modules/fnrh/enqueue';
import { InvalidTransitionError, lockReservation } from '@/modules/reservations/shared';
import { NotFoundError } from '@/server/auth/errors';
import { requireMembership } from '@/server/auth/session';
import { withTenant } from '@/server/db/tenant';

import { fichaSchemaFor, writeFicha } from './ficha';
import { loadFnrhDomains } from './fnrh-domains';
import { clearGuestPersonalData } from './lgpd';
import { guestCapacity, reservationGuests } from './reservation-guests';

/** A reserva já tem tantos hóspedes quanto adultos e crianças das estadias. */
export class CompanionLimitError extends Error {
  constructor() {
    super('A reserva já tem todos os hóspedes cadastrados.');
    this.name = 'CompanionLimitError';
  }
}

export const ALREADY_SENT_TO_FNRH = 'Este hóspede já foi enviado ao governo.';
export const PRIMARY_NOT_REMOVABLE =
  'O hóspede principal não pode ser removido. Para trocar, edite a ficha dele.';

const addInput = z.object({
  reservationId: z.uuid(),
  guardianGuestId: z.uuid().nullish(),
  data: z.record(z.string(), z.unknown()),
});

export interface AddCompanionInput {
  reservationId: string;
  /** Validado no serviço com as opções oficiais em vigor (`fichaSchemaFor`). */
  data: Record<string, unknown>;
  /** Responsável (quando menor): precisa ser hóspede da mesma reserva. */
  guardianGuestId?: string | null;
}

/** Cadastra um acompanhante com a ficha preenchida (o que vier: pode ficar incompleta). */
export async function addCompanion(
  headers: Headers,
  tenantSlug: string,
  rawInput: AddCompanionInput,
  now: Date = new Date(),
): Promise<{ guestId: string }> {
  const { userId, tenantId } = await requireMembership(headers, tenantSlug, 'frontdesk.operate', {
    allowWhenSuspended: true,
  });
  const parsed = addInput.safeParse(rawInput);
  if (!parsed.success) throw new NotFoundError();
  const { reservationId, guardianGuestId, data } = parsed.data;
  return withTenant(tenantId, async (tx) => {
    await lockReservation(tx, tenantId, reservationId);
    const rows = await reservationGuests(tx, tenantId, reservationId);
    if (rows.length >= (await guestCapacity(tx, tenantId, reservationId))) {
      throw new CompanionLimitError();
    }
    if (guardianGuestId && !rows.some((row) => row.guestId === guardianGuestId)) {
      throw new NotFoundError();
    }
    // Erros no caminho ['data', campo], como a action da ficha espera.
    const ficha = z
      .object({ data: fichaSchemaFor(await loadFnrhDomains(tx)) })
      .parse({ data }).data;

    const guest = await tx.guest.create({
      data: { tenantId, name: ficha.name },
      select: { id: true },
    });
    await tx.reservationGuest.create({
      data: {
        tenantId,
        reservationId,
        guestId: guest.id,
        isPrimary: false,
        guardianGuestId: guardianGuestId ?? null,
        position: Math.max(0, ...rows.map((row) => row.position)) + 1,
      },
    });
    // O motivo e o transporte são da reserva: em branco aqui não apagam os do principal.
    await writeFicha(tx, tenantId, reservationId, guest.id, () => ficha, {
      keepBlank: ['travelReason', 'transportMode'],
      now,
    });
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'guest.companion_added',
      entity: 'guest',
      entityId: guest.id,
      metadata: { guestId: guest.id },
    });
    await reconcileFnrh(tx, tenantId, reservationId, { now });
    return { guestId: guest.id };
  });
}

const removeInput = z.object({ reservationId: z.uuid(), guestId: z.uuid() });

export interface RemoveCompanionInput {
  reservationId: string;
  guestId: string;
}

/** Tira o acompanhante da reserva e limpa os dados dele. Principal e quem já foi ao governo: não. */
export async function removeCompanion(
  headers: Headers,
  tenantSlug: string,
  rawInput: RemoveCompanionInput,
  now: Date = new Date(),
): Promise<void> {
  const { userId, tenantId } = await requireMembership(headers, tenantSlug, 'frontdesk.operate', {
    allowWhenSuspended: true,
  });
  const parsed = removeInput.safeParse(rawInput);
  if (!parsed.success) throw new NotFoundError();
  const { reservationId, guestId } = parsed.data;
  await withTenant(tenantId, async (tx) => {
    const { status } = await lockReservation(tx, tenantId, reservationId);
    const rows = await reservationGuests(tx, tenantId, reservationId);
    const row = rows.find((r) => r.guestId === guestId);
    if (!row) throw new NotFoundError();
    if (row.isPrimary) throw new InvalidTransitionError(status, null, PRIMARY_NOT_REMOVABLE);
    // Em voo (`PROCESSING`) conta como enviado: o job pode estar incluindo agora.
    const sent = await tx.fnrhSubmission.count({
      where: { tenantId, guestId, status: { in: ['SENT', 'PROCESSING'] } },
    });
    if (row.fnrhHospedeId || sent > 0) {
      throw new InvalidTransitionError(status, null, ALREADY_SENT_TO_FNRH);
    }

    // Quem tinha este hóspede como responsável fica sem (o documento do responsável volta a valer).
    await tx.reservationGuest.updateMany({
      where: { tenantId, reservationId, guardianGuestId: guestId },
      data: { guardianGuestId: null },
    });
    if (row.linkId) {
      await tx.reservationGuest.delete({ where: { id: row.linkId } });
    }
    await tx.fnrhSubmission.updateMany({
      where: { tenantId, reservationId, guestId, status: { in: ['PENDING', 'BLOCKED', 'FAILED'] } },
      data: { status: 'CANCELLED' },
    });
    await tx.guestSensitive.deleteMany({ where: { tenantId, guestId } });
    await tx.guestDocument.updateMany({
      where: { tenantId, guestId, deletedAt: null },
      data: { deletedAt: now, deleteReason: 'MANUAL' },
    });
    await clearGuestPersonalData(tx, tenantId, guestId, now);
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'guest.companion_removed',
      entity: 'guest',
      entityId: guestId,
      metadata: { guestId },
    });
    await reconcileFnrh(tx, tenantId, reservationId, { now });
  });
}
