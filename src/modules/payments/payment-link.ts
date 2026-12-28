import { createHash } from 'node:crypto';

import { z } from 'zod';

import { publicUrl } from '@/config/public-url';
import type { MessageChannel } from '@/generated/prisma/enums';
import { fromDbDate, startOfDayIn } from '@/lib/dates';
import { normalizeBrPhone } from '@/lib/phone';
import { recordAudit } from '@/modules/audit/audit';
import { generatePublicToken } from '@/modules/booking/public-booking';
import { firstNameOf } from '@/modules/messages/enqueue';
import { enqueueManualMessage } from '@/modules/messages/manual';
import { BUTTON_PARAM } from '@/modules/messages/templates';
import { InvalidTransitionError, lockReservation, mapped } from '@/modules/reservations/shared';
import { NotFoundError } from '@/server/auth/errors';
import { requireMembership } from '@/server/auth/session';
import { withTenant, type TenantTx } from '@/server/db/tenant';

const DAY_MS = 86_400_000;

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

interface IssuedPaymentLink {
  link: PaymentLink;
  token: string;
  code: string;
  createdNewToken: boolean;
  guestId: string;
  guestName: string;
  hotelName: string;
  /** Fim do prazo do sinal (a reserva expira e o link para de servir); null sem prazo. */
  holdExpiresAt: Date | null;
  /** Início do dia da primeira entrada, no fuso do hotel. */
  arrival: Date | null;
}

/**
 * Núcleo da emissão, na transação: trava a reserva, exige `PENDING`, reaproveita o
 * `publicToken` (ou cria um) e grava `reservation.payment_link_created` quando o token é novo
 * ou quando `auditAlways` (o botão "Gerar link").
 */
async function issuePaymentLink(
  tx: TenantTx,
  tenantId: string,
  userId: string,
  slug: string,
  reservationId: string,
  generateToken: () => string,
  auditAlways: boolean,
): Promise<IssuedPaymentLink> {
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
      holdExpiresAt: true,
      guestId: true,
      guest: { select: { name: true, phone: true } },
      tenant: { select: { name: true, timezone: true } },
      stays: { orderBy: { checkIn: 'asc' }, take: 1, select: { checkIn: true } },
    },
  });
  const createdNewToken = !reservation.publicToken;
  const token = reservation.publicToken || generateToken();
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
  if (createdNewToken || auditAlways) {
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'reservation.payment_link_created',
      entity: 'reservation',
      entityId: reservationId,
      metadata: { reservationId, code, createdNewToken, hasWhatsapp: link.whatsappUrl !== null },
    });
  }
  const firstStay = reservation.stays[0];
  return {
    link,
    token,
    code,
    createdNewToken,
    guestId: reservation.guestId,
    guestName: reservation.guest.name,
    hotelName: reservation.tenant.name,
    holdExpiresAt: reservation.holdExpiresAt,
    arrival: firstStay
      ? startOfDayIn(reservation.tenant.timezone, fromDbDate(firstStay.checkIn))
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
      const issued = await issuePaymentLink(
        tx,
        tenantId,
        userId,
        slug,
        reservationId,
        deps.generateToken ?? generatePublicToken,
        true,
      );
      return issued.link;
    }),
  );
}

/** O link e os canais que entraram na fila agora (vazio quando já estava na fila). */
export interface SentPaymentLink extends PaymentLink {
  queued: MessageChannel[];
}

/**
 * "Enviar ao hóspede" no cartão do link de pagamento (spec 5B §5.5.5), `frontdesk.operate`,
 * recusado com o hotel suspenso: emite o link se ainda não há (o mesmo de "Gerar link") e
 * enfileira `link_pagamento` para o principal na mesma transação. A chave usa o prefixo do
 * SHA-256 do token (o token não vai em claro), então mandar de novo o mesmo link não duplica.
 * Vale até o fim do prazo do sinal (sem prazo, até o dia da entrada). Sem canal elegível,
 * recusa (`MessageNotSentError`) sem criar o token.
 */
export async function sendPaymentLinkMessage(
  headers: Headers,
  slug: string,
  { reservationId }: { reservationId: string },
  now: Date = new Date(),
  deps: { generateToken?: () => string } = {},
): Promise<SentPaymentLink> {
  const { tenantId, userId } = await requireMembership(headers, slug, 'frontdesk.operate');
  if (!z.uuid().safeParse(reservationId).success) throw new NotFoundError();

  return mapped(() =>
    withTenant(tenantId, async (tx) => {
      const issued = await issuePaymentLink(
        tx,
        tenantId,
        userId,
        slug,
        reservationId,
        deps.generateToken ?? generatePublicToken,
        false,
      );
      const tokenPrefix = createHash('sha256').update(issued.token).digest('hex').slice(0, 16);
      const queued = await enqueueManualMessage(tx, tenantId, userId, {
        template: 'link_pagamento',
        reservationId,
        guestId: issued.guestId,
        params: {
          nome: firstNameOf(issued.guestName),
          codigo: issued.code,
          hotel: issued.hotelName,
          [BUTTON_PARAM]: `${slug}/r/${issued.token}`,
        },
        idempotencyBase: `link_pagamento:${reservationId}:${tokenPrefix}`,
        staleAt: issued.holdExpiresAt ?? issued.arrival ?? new Date(now.getTime() + DAY_MS),
        now,
      });
      return { ...issued.link, queued };
    }),
  );
}
