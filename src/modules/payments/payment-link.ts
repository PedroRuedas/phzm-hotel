import { z } from 'zod';

import { publicUrl } from '@/config/public-url';
import { normalizeBrPhone } from '@/lib/phone';
import { recordAudit } from '@/modules/audit/audit';
import { generatePublicToken } from '@/modules/booking/public-booking';
import { InvalidTransitionError, lockReservation, mapped } from '@/modules/reservations/shared';
import { NotFoundError } from '@/server/auth/errors';
import { requireMembership } from '@/server/auth/session';
import { withTenant } from '@/server/db/tenant';

export interface PaymentLink {
  url: string;
  whatsappUrl: string | null;
}

export function buildPaymentLink(
  slug: string,
  token: string,
  contact: { code: string; hotelName: string; phone: string | null },
): PaymentLink {
  const url = publicUrl(`/reservar/${slug}/r/${token}`);
  const phone = contact.phone && normalizeBrPhone(contact.phone);
  const message = `Olá! Aqui é da recepção de ${contact.hotelName}. Você pode pagar o sinal da reserva ${contact.code} por este link: ${url}`;
  return {
    url,
    whatsappUrl: phone
      ? `https://wa.me/${phone.slice(1)}?text=${encodeURIComponent(message)}`
      : null,
  };
}

/** Emite o link da ficha. A página pública faz a coleta de dados e a emissão do Pix. */
export async function createPaymentLink(
  headers: Headers,
  slug: string,
  { reservationId }: { reservationId: string },
  deps: { generateToken?: () => string } = {},
): Promise<PaymentLink> {
  const { tenantId, userId } = await requireMembership(headers, slug, 'reservations.write');
  if (!z.uuid().safeParse(reservationId).success) throw new NotFoundError();

  return mapped(() =>
    withTenant(tenantId, async (tx) => {
      const { status, code } = await lockReservation(tx, tenantId, reservationId);
      if (status !== 'PENDING') {
        throw new InvalidTransitionError(
          status,
          null,
          'Só é possível gerar o link de pagamento enquanto a reserva aguarda o sinal.',
        );
      }
      const reservation = await tx.reservation.findUniqueOrThrow({
        where: { tenantId_id: { tenantId, id: reservationId } },
        select: {
          publicToken: true,
          guest: { select: { phone: true } },
          tenant: { select: { name: true } },
        },
      });
      const createdNewToken = !reservation.publicToken;
      const token = reservation.publicToken || (deps.generateToken ?? generatePublicToken)();
      if (createdNewToken) {
        await tx.reservation.update({
          where: { tenantId_id: { tenantId, id: reservationId } },
          data: { publicToken: token },
        });
      }

      const link = buildPaymentLink(slug, token, {
        code,
        hotelName: reservation.tenant.name,
        phone: reservation.guest.phone,
      });
      await recordAudit(tx, {
        actorUserId: userId,
        action: 'reservation.payment_link_created',
        entity: 'reservation',
        entityId: reservationId,
        metadata: { reservationId, code, createdNewToken, hasWhatsapp: link.whatsappUrl !== null },
      });
      return link;
    }),
  );
}
