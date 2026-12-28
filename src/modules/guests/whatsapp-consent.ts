/**
 * A recepção grava, na ficha, a autorização de avisos pelo WhatsApp de um hóspede da reserva
 * ("O hóspede autorizou avisos pelo WhatsApp") ou a saída ("Parar mensagens pelo WhatsApp"),
 * spec 5B §5.5.2. `frontdesk.operate`; passa com o hotel suspenso, como a ficha (parar mensagens
 * nunca pode ficar travado). O audit leva só ids e a origem, nunca o telefone.
 */
import { z } from 'zod';

import { recordAudit } from '@/modules/audit/audit';
import {
  recordWhatsappOptIn,
  recordWhatsappOptOut,
  whatsappOptInState,
  type WhatsappOptInState,
} from '@/modules/messages/consent';
import { lockReservation } from '@/modules/reservations/shared';
import { NotFoundError } from '@/server/auth/errors';
import { requireMembership } from '@/server/auth/session';
import { withTenant } from '@/server/db/tenant';

import { GuestAnonymizedError } from './ficha';
import { reservationGuests } from './reservation-guests';

const setInput = z.object({
  reservationId: z.uuid(),
  guestId: z.uuid(),
  optIn: z.boolean(),
});

export interface SetWhatsappOptInInput {
  reservationId: string;
  guestId: string;
  /** `true`: o hóspede autorizou; `false`: parar mensagens. */
  optIn: boolean;
}

/**
 * Autoriza (`optIn: true`, origem `DESK`) ou para (`optIn: false`) os avisos pelo WhatsApp de
 * um hóspede da reserva. Hóspede fora da reserva ou ids malformados: 404; anonimizado:
 * `GuestAnonymizedError`. Pedir o que já vale não grava nem audita. Devolve a situação nova.
 */
export async function setWhatsappOptIn(
  headers: Headers,
  tenantSlug: string,
  rawInput: SetWhatsappOptInInput,
  now: Date = new Date(),
): Promise<{ state: WhatsappOptInState; changed: boolean }> {
  const { userId, tenantId } = await requireMembership(headers, tenantSlug, 'frontdesk.operate', {
    allowWhenSuspended: true,
  });
  const parsed = setInput.safeParse(rawInput);
  if (!parsed.success) throw new NotFoundError();
  const { reservationId, guestId, optIn } = parsed.data;
  return withTenant(tenantId, async (tx) => {
    // A mesma trava da ficha e da anonimização (LGPD): nunca se cruzam.
    await lockReservation(tx, tenantId, reservationId);
    const rows = await reservationGuests(tx, tenantId, reservationId);
    if (!rows.some((row) => row.guestId === guestId)) throw new NotFoundError();
    const g = await tx.guest.findFirst({
      where: { tenantId, id: guestId },
      select: { anonymizedAt: true, whatsappOptInAt: true, whatsappOptOutAt: true },
    });
    if (!g) throw new NotFoundError();
    if (g.anonymizedAt) throw new GuestAnonymizedError();
    const current = whatsappOptInState(g);
    if (optIn) {
      if (current === 'OPTED_IN') return { state: current, changed: false };
      await recordWhatsappOptIn(tx, tenantId, guestId, 'DESK', now);
      await recordAudit(tx, {
        actorUserId: userId,
        action: 'guest.whatsapp_opt_in',
        entity: 'guest',
        entityId: guestId,
        metadata: { source: 'DESK' },
      });
      return { state: 'OPTED_IN', changed: true };
    }
    if (current !== 'OPTED_IN') return { state: current, changed: false };
    await recordWhatsappOptOut(tx, tenantId, guestId, now);
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'guest.whatsapp_opt_out',
      entity: 'guest',
      entityId: guestId,
      metadata: { guestId },
    });
    return { state: 'OPTED_OUT', changed: true };
  });
}
