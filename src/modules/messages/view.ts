/**
 * Telas de mensagens (spec 5B §5.5.8): o histórico de avisos no cartão "Mensagens" da ficha da
 * reserva e o bloco "Mensagens não entregues" da tela Hoje. Só leitura, em `withTenant`.
 *
 * Nada aqui devolve telefone, e-mail, parâmetros do template ou o `toLookup`: a tela mostra o
 * nome do aviso em palavras, o canal, o status em palavras e o horário. A supressão do número
 * (o "PARAR" pelo próprio WhatsApp, global) é lida pela função `whatsapp_is_suppressed`.
 */
import { z } from 'zod';

import { phoneLookupOf, whatsappOptInState, type WhatsappOptInState } from './consent';
import { TEMPLATES } from './templates';

import type { MessageChannel, MessageStatus } from '@/generated/prisma/enums';
import { NotFoundError } from '@/server/auth/errors';
import { requireMembership } from '@/server/auth/session';
import { withTenant } from '@/server/db/tenant';

/** Código da Meta para "o número não tem WhatsApp" (§5.5.8). */
export const META_NO_WHATSAPP = '131026';

export const NO_WHATSAPP_TEXT = 'Não entregue: o número não tem WhatsApp';

export const SUPPRESSED_TEXT =
  'Este número pediu para não receber avisos. Para voltar, o hóspede responde VOLTAR.';

/** "Mensagens não entregues" olha só os últimos 7 dias. */
export const FAILED_WINDOW_MS = 7 * 24 * 3_600_000;

export const MESSAGE_STATUS_TEXT: Record<MessageStatus, string> = {
  QUEUED: 'Na fila',
  // Para quem atende, a linha que o worker está mandando agora ainda está na fila.
  SENDING: 'Na fila',
  SENT: 'Enviada',
  DELIVERED: 'Entregue',
  READ: 'Lida',
  FAILED: 'Não entregue',
  CANCELLED: 'Cancelada',
};

/** Nome do aviso em palavras ("Confirmação", "Link da ficha"); template desconhecido, "Aviso". */
export function messageLabel(template: string): string {
  return template in TEMPLATES ? TEMPLATES[template as keyof typeof TEMPLATES].label : 'Aviso';
}

/** Status em palavras; a falha por número sem WhatsApp diz o motivo. */
export function messageStatusText(row: {
  status: MessageStatus;
  metaCode: string | null;
  lastError: string | null;
}): string {
  if (
    row.status === 'FAILED' &&
    (row.metaCode === META_NO_WHATSAPP || row.lastError === `WA_${META_NO_WHATSAPP}`)
  ) {
    return NO_WHATSAPP_TEXT;
  }
  return MESSAGE_STATUS_TEXT[row.status];
}

/** O horário que importa para o status (lida → quando leu; na fila → quando entrou). */
function statusAt(row: {
  status: MessageStatus;
  createdAt: Date;
  sentAt: Date | null;
  deliveredAt: Date | null;
  readAt: Date | null;
  failedAt: Date | null;
}): Date {
  switch (row.status) {
    case 'READ':
      return row.readAt ?? row.deliveredAt ?? row.sentAt ?? row.createdAt;
    case 'DELIVERED':
      return row.deliveredAt ?? row.sentAt ?? row.createdAt;
    case 'SENT':
      return row.sentAt ?? row.createdAt;
    case 'FAILED':
      return row.failedAt ?? row.createdAt;
    default:
      return row.createdAt;
  }
}

export interface ReservationMessageItem {
  id: string;
  label: string;
  channel: MessageChannel;
  status: MessageStatus;
  statusText: string;
  at: Date;
}

export interface ReservationMessages {
  /** A autorização do WhatsApp do hóspede principal: `at` da autorização ou da saída. */
  optIn: { state: WhatsappOptInState; at: Date | null };
  /** O número do principal pediu PARAR pelo WhatsApp (vale para todos os hotéis). */
  suppressed: boolean;
  /** Do mais novo para o mais antigo. */
  items: ReservationMessageItem[];
}

/** Um cartão de reserva mostra no máximo isto (a reserva comum tem meia dúzia). */
const MAX_ITEMS = 50;

/**
 * Avisos da reserva `reservationId` para o cartão "Mensagens" da ficha (`frontdesk.operate`,
 * passa com o hotel suspenso: é só leitura). Id malformado ou de outro hotel: `NotFoundError`.
 */
export async function reservationMessages(
  headers: Headers,
  slug: string,
  reservationId: string,
): Promise<ReservationMessages> {
  const { tenantId } = await requireMembership(headers, slug, 'frontdesk.operate', {
    allowWhenSuspended: true,
  });
  if (!z.uuid().safeParse(reservationId).success) throw new NotFoundError();
  return withTenant(tenantId, async (tx) => {
    const reservation = await tx.reservation.findFirst({
      where: { tenantId, id: reservationId },
      select: {
        guest: {
          select: {
            phone: true,
            whatsappOptInAt: true,
            whatsappOptOutAt: true,
            anonymizedAt: true,
          },
        },
      },
    });
    if (!reservation) throw new NotFoundError();
    const { guest } = reservation;
    const state = whatsappOptInState(guest);
    const at =
      state === 'OPTED_IN'
        ? guest.whatsappOptInAt
        : state === 'OPTED_OUT'
          ? guest.whatsappOptOutAt
          : null;

    let suppressed = false;
    const lookup = guest.anonymizedAt ? null : phoneLookupOf(guest.phone);
    if (lookup) {
      const rows = await tx.$queryRaw<{ suppressed: boolean }[]>`
        select public.whatsapp_is_suppressed(${lookup}) as suppressed`;
      suppressed = rows[0]?.suppressed ?? false;
    }

    const rows = await tx.messageLog.findMany({
      where: { tenantId, reservationId },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      take: MAX_ITEMS,
      select: {
        id: true,
        template: true,
        channel: true,
        status: true,
        metaCode: true,
        lastError: true,
        createdAt: true,
        sentAt: true,
        deliveredAt: true,
        readAt: true,
        failedAt: true,
      },
    });
    return {
      optIn: { state, at },
      suppressed,
      items: rows.map((row) => ({
        id: row.id,
        label: messageLabel(row.template),
        channel: row.channel,
        status: row.status,
        statusText: messageStatusText(row),
        at: statusAt(row),
      })),
    };
  });
}

export interface FailedMessage {
  reservationCode: string;
  label: string;
  at: Date;
}

/**
 * Avisos que não chegaram (`FAILED`) nos últimos 7 dias, para "Mensagens não entregues" em Hoje
 * (`reservations.write`, como os outros alertas da tela; passa com o hotel suspenso). Só os
 * avisos de reserva; o mais recente primeiro.
 */
export async function failedMessagesSince(
  headers: Headers,
  slug: string,
  now: Date,
): Promise<FailedMessage[]> {
  const { tenantId } = await requireMembership(headers, slug, 'reservations.write', {
    allowWhenSuspended: true,
  });
  const since = new Date(now.getTime() - FAILED_WINDOW_MS);
  return withTenant(tenantId, async (tx) => {
    const rows = await tx.messageLog.findMany({
      where: {
        tenantId,
        status: 'FAILED',
        reservationId: { not: null },
        OR: [{ failedAt: { gte: since } }, { failedAt: null, createdAt: { gte: since } }],
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      take: MAX_ITEMS,
      select: {
        template: true,
        createdAt: true,
        failedAt: true,
        reservation: { select: { code: true } },
      },
    });
    return rows
      .filter((row) => row.reservation)
      .map((row) => ({
        reservationCode: row.reservation!.code,
        label: messageLabel(row.template),
        at: row.failedAt ?? row.createdAt,
      }))
      .sort((a, b) => b.at.getTime() - a.at.getTime());
  });
}
