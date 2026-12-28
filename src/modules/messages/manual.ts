/**
 * Envio manual de avisos pela ficha da reserva (spec 5B §5.5.5): "Enviar ao hóspede" no
 * `PrecheckinCard` (`pre_checkin`) e no `PaymentLinkCard` (`link_pagamento`), com
 * `frontdesk.operate` e recusado com o hotel suspenso.
 *
 * Diferente dos gatilhos automáticos, aqui quem clicou precisa saber se algo saiu: sem canal
 * elegível (nem WhatsApp autorizado nem e-mail) ou sem a chave de cifra, o envio recusa com uma
 * mensagem e a transação do chamador volta (o link não é trocado à toa). Cada linha nova ganha
 * o audit `message.queued` `{ messageId, template, channel }`, sem telefone nem e-mail.
 */
import { z } from 'zod';

import { enqueueGuestMessage, guestMessageChannels, type EnqueueInput } from './enqueue';

import type { MessageChannel } from '@/generated/prisma/enums';
import { recordAudit } from '@/modules/audit/audit';
import { isPanelLocked } from '@/modules/billing/gates';
import { NotFoundError } from '@/server/auth/errors';
import { requireMembership } from '@/server/auth/session';
import { withTenant, type TenantTx } from '@/server/db/tenant';

export const NO_MESSAGE_CHANNEL =
  'O hóspede não tem WhatsApp autorizado nem e-mail. Copie o link e mande por outro meio.';
export const MESSAGES_UNAVAILABLE =
  'O envio pelo sistema não está disponível agora. Copie o link e mande por outro meio.';

/** Nada pôde ir para a fila: sem canal elegível ou sem a chave de cifra. */
export class MessageNotSentError extends Error {
  readonly code: 'NO_CHANNEL' | 'UNAVAILABLE';

  constructor(code: 'NO_CHANNEL' | 'UNAVAILABLE') {
    super(code === 'NO_CHANNEL' ? NO_MESSAGE_CHANNEL : MESSAGES_UNAVAILABLE);
    this.name = 'MessageNotSentError';
    this.code = code;
  }
}

/**
 * Enfileira o aviso pedido pela recepção, na transação do chamador, e audita cada linha nova.
 * Devolve os canais que entraram agora (vazio quando o mesmo envio já estava na fila).
 */
export async function enqueueManualMessage(
  tx: TenantTx,
  tenantId: string,
  userId: string,
  input: Omit<EnqueueInput, 'queuedByUserId'>,
): Promise<MessageChannel[]> {
  const result = await enqueueGuestMessage(tx, tenantId, { ...input, queuedByUserId: userId });
  if (result.skipped) throw new MessageNotSentError('UNAVAILABLE');
  if (result.eligible.length === 0) throw new MessageNotSentError('NO_CHANNEL');
  for (const message of result.messages) {
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'message.queued',
      entity: 'message_log',
      entityId: message.id,
      metadata: { messageId: message.id, template: message.template, channel: message.channel },
    });
  }
  return result.queued;
}

/**
 * Por onde "Enviar ao hóspede" mandaria agora o aviso ao principal da reserva (a tela mostra o
 * botão só com algum canal). Hotel suspenso: nenhum, porque o envio manual recusa. Os dois
 * avisos manuais (`pre_checkin` e `link_pagamento`) têm a mesma regra de canais.
 */
export async function manualMessageChannels(
  headers: Headers,
  slug: string,
  reservationId: string,
): Promise<MessageChannel[]> {
  const { tenantId } = await requireMembership(headers, slug, 'frontdesk.operate', {
    allowWhenSuspended: true,
  });
  if (!z.uuid().safeParse(reservationId).success) throw new NotFoundError();
  return withTenant(tenantId, async (tx) => {
    const tenant = await tx.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { status: true },
    });
    if (isPanelLocked(tenant.status)) return [];
    const reservation = await tx.reservation.findFirst({
      where: { tenantId, id: reservationId },
      select: { guestId: true },
    });
    if (!reservation) throw new NotFoundError();
    return guestMessageChannels(tx, tenantId, reservation.guestId, 'pre_checkin');
  });
}
