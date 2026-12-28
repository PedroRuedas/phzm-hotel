/**
 * Caixa de saída dos avisos ao hóspede (spec 5B §5.5.5): "enfileirar" é gravar linhas `QUEUED`
 * em `message_log`, na transação do evento. Quem envia é o job `messages.send` (Task 14), que
 * relê telefone, e-mail, autorização e supressão antes de chamar a Meta. Aqui nada chama a Meta
 * nem o Resend.
 *
 * Uma linha por canal elegível (`eligibleChannels`), com chave de idempotência
 * `<idempotencyBase>:<canal>` única por hotel: repetir o evento não duplica. As variáveis do
 * template vão cifradas e presas à linha (`sealBound(..., 'messages', '<tenantId>:<id>')`); o
 * telefone e o e-mail não vão para a linha (só o hash de busca e os quatro últimos dígitos do
 * telefone, para o WhatsApp).
 */
import { randomUUID } from 'node:crypto';

import { eligibleChannels } from './eligibility';
import { TEMPLATES, BUTTON_PARAM, type TemplateName } from './templates';

import type { MessageChannel } from '@/generated/prisma/enums';
import { fromDbDate, type LocalDate } from '@/lib/dates';
import { isPanelLocked } from '@/modules/billing/gates';
import { phoneLookupOf, whatsappOptInState } from '@/modules/messages/consent';
import { whatsappConfigured, whatsappSenderId } from '@/modules/whatsapp/api/get-client';
import { normalizeWaId } from '@/modules/whatsapp/phone';
import type { TenantTx } from '@/server/db/tenant';
import { SecretError, sealBound } from '@/server/security/secrets';

const HOUR_MS = 3_600_000;
/** A confirmação que não saiu em 48 h perdeu o sentido (§5.5.5). */
const CONFIRMATION_STALE_MS = 48 * HOUR_MS;

/** Template com o botão "Falar com a pousada" e a sua variante para o hotel sem WhatsApp. */
const WITHOUT_CONTACT: Partial<Record<TemplateName, TemplateName>> = {
  reserva_confirmada: 'reserva_confirmada_sem_contato',
  lembrete_checkin: 'lembrete_checkin_sem_contato',
};

export type EnqueueInput = {
  template: TemplateName;
  reservationId: string;
  guestId: string;
  /** Variáveis do template pelo nome; o `botao` do `wa.me` é preenchido aqui. */
  params: Record<string, string>;
  /** Sem token nem dado pessoal em claro: `reserva_confirmada:<reservationId>` etc. */
  idempotencyBase: string;
  staleAt: Date;
  /** Restringe os canais (envio manual); sempre cruzado com os elegíveis. */
  channels?: MessageChannel[];
  queuedByUserId?: string;
  now: Date;
};

export type QueuedMessage = { id: string; channel: MessageChannel; template: TemplateName };

export type EnqueueResult = {
  /** Canais que ganharam linha nova agora (os já enfileirados antes não entram). */
  queued: MessageChannel[];
  /** As linhas novas, para o audit `message.queued` dos envios manuais. */
  messages: QueuedMessage[];
  /** Canais elegíveis (já cruzados com `channels`), mesmo os que já estavam na fila. */
  eligible: MessageChannel[];
  /** Nada foi gravado por falta da chave de cifra. */
  skipped: boolean;
};

function last4(phone: string): string | null {
  const waId = normalizeWaId(phone);
  return waId ? waId.slice(-4) : null;
}

type GuestReach = {
  /** O template que sai: a variante `_sem_contato` quando o hotel não tem `whatsappContact`. */
  template: TemplateName;
  /** O `botao` do `wa.me` já preenchido (ou tirado) conforme o template. */
  params: Record<string, string>;
  phone: string | null;
  toLookup: string | null;
  eligible: MessageChannel[];
};

/**
 * Quem o aviso alcança: lê o hóspede, o hotel (status e `whatsappContact`) e a supressão do
 * número, e decide a variante e os canais elegíveis. `null` quando o hóspede não existe.
 */
async function reachOf(
  tx: TenantTx,
  tenantId: string,
  guestId: string,
  template: TemplateName,
  inputParams: Record<string, string>,
): Promise<GuestReach | null> {
  // Uma consulta por vez: a transação é uma conexão só.
  const guest = await tx.guest.findFirst({
    where: { tenantId, id: guestId },
    select: {
      phone: true,
      email: true,
      whatsappOptInAt: true,
      whatsappOptOutAt: true,
      anonymizedAt: true,
    },
  });
  if (!guest) return null;
  const tenant = await tx.tenant.findUniqueOrThrow({
    where: { id: tenantId },
    select: { status: true },
  });
  const settings = await tx.tenantSettings.findFirst({
    where: { tenantId },
    select: { whatsappContact: true },
  });

  const contact = settings?.whatsappContact ?? null;
  const params = { ...inputParams };
  let resolved = template;
  if (TEMPLATES[resolved].button === 'wa_me') {
    if (contact) {
      params[BUTTON_PARAM] = contact;
    } else {
      resolved = WITHOUT_CONTACT[resolved] ?? resolved;
      delete params[BUTTON_PARAM];
    }
  }

  const toLookup = phoneLookupOf(guest.phone);
  let suppressed = false;
  if (toLookup) {
    const rows = await tx.$queryRaw<{ suppressed: boolean }[]>`
      select public.whatsapp_is_suppressed(${toLookup}) as suppressed`;
    suppressed = rows[0]?.suppressed ?? false;
  }
  const eligible = eligibleChannels({
    whatsappConfigured: whatsappConfigured(),
    // Sem hash (número que não vira WhatsApp, ou sem a chave) não há como casar a supressão.
    phone: toLookup ? guest.phone : null,
    email: guest.email,
    optIn: whatsappOptInState(guest),
    suppressed,
    anonymized: guest.anonymizedAt !== null,
    suspended: isPanelLocked(tenant.status),
    template: resolved,
  });
  return { template: resolved, params, phone: guest.phone, toLookup, eligible };
}

/** Canais por onde o aviso sairia agora para o hóspede (sem gravar nada). */
export async function guestMessageChannels(
  tx: TenantTx,
  tenantId: string,
  guestId: string,
  template: TemplateName,
): Promise<MessageChannel[]> {
  return (await reachOf(tx, tenantId, guestId, template, {}))?.eligible ?? [];
}

/**
 * Grava as linhas `QUEUED` dos canais elegíveis para o hóspede, na transação do chamador.
 * Hotel sem `whatsappContact`: a variante `_sem_contato` (sem botão). Sem a chave de cifra
 * (`PAYMENTS_ENCRYPTION_KEY`, exigida só com Mercado Pago, WhatsApp, FNRH ou documentos), não
 * enfileira nada (`skipped`): o evento (a reserva) segue.
 */
export async function enqueueGuestMessage(
  tx: TenantTx,
  tenantId: string,
  input: EnqueueInput,
): Promise<EnqueueResult> {
  const reach = await reachOf(tx, tenantId, input.guestId, input.template, input.params);
  if (!reach) return { queued: [], messages: [], eligible: [], skipped: false };
  const { template, params, phone, toLookup } = reach;
  const channels = input.channels
    ? reach.eligible.filter((c) => input.channels!.includes(c))
    : reach.eligible;
  if (channels.length === 0) return { queued: [], messages: [], eligible: [], skipped: false };

  const result: EnqueueResult = { queued: [], messages: [], eligible: channels, skipped: false };
  const plain = JSON.stringify(params);
  for (const channel of channels) {
    const id = randomUUID();
    let paramsEnc: string;
    try {
      paramsEnc = sealBound(plain, 'messages', `${tenantId}:${id}`);
    } catch (error) {
      if (!(error instanceof SecretError)) throw error;
      console.error(
        JSON.stringify({ event: 'messages.enqueue_skipped', tenantId, code: 'NO_ENCRYPTION_KEY' }),
      );
      return { queued: [], messages: [], eligible: channels, skipped: true };
    }
    const whatsapp = channel === 'WHATSAPP';
    const { count } = await tx.messageLog.createMany({
      data: [
        {
          id,
          tenantId,
          reservationId: input.reservationId,
          guestId: input.guestId,
          channel,
          template,
          status: 'QUEUED',
          idempotencyKey: `${input.idempotencyBase}:${channel}`,
          paramsEnc,
          toLookup: whatsapp ? toLookup : null,
          toLast4: whatsapp && phone ? last4(phone) : null,
          senderId: whatsapp ? whatsappSenderId() : null,
          nextAttemptAt: input.now,
          staleAt: input.staleAt,
          queuedByUserId: input.queuedByUserId ?? null,
        },
      ],
      // ON CONFLICT DO NOTHING na chave (tenant_id, idempotency_key).
      skipDuplicates: true,
    });
    if (count === 1) {
      result.queued.push(channel);
      result.messages.push({ id, channel, template });
    }
  }
  return result;
}

/** `2034-02-10` → `10/02/2034`. */
export function brDate(d: LocalDate): string {
  const [y, m, day] = d.split('-');
  return `${day}/${m}/${y}`;
}

/** O `{{nome}}` dos templates: só o primeiro nome. */
export function firstNameOf(name: string): string {
  return name.trim().split(/\s+/)[0] ?? '';
}

/**
 * Enfileira `reserva_confirmada` para o hóspede principal (toda passagem para `CONFIRMED`:
 * `applyDepositApproved` e a reserva de balcão que já nasce confirmada). Entrada e saída são
 * a primeira entrada e a última saída das estadias. Idempotente por reserva.
 */
export async function enqueueReservationConfirmed(
  tx: TenantTx,
  tenantId: string,
  reservationId: string,
  now: Date,
): Promise<EnqueueResult> {
  const reservation = await tx.reservation.findFirstOrThrow({
    where: { tenantId, id: reservationId },
    select: {
      code: true,
      guestId: true,
      guest: { select: { name: true } },
      tenant: { select: { name: true } },
      stays: { select: { checkIn: true, checkOut: true } },
    },
  });
  if (reservation.stays.length === 0) {
    return { queued: [], messages: [], eligible: [], skipped: false };
  }
  const checkIns = reservation.stays.map((s) => fromDbDate(s.checkIn)).sort();
  const checkOuts = reservation.stays.map((s) => fromDbDate(s.checkOut)).sort();
  return enqueueGuestMessage(tx, tenantId, {
    template: 'reserva_confirmada',
    reservationId,
    guestId: reservation.guestId,
    params: {
      nome: firstNameOf(reservation.guest.name),
      codigo: reservation.code,
      hotel: reservation.tenant.name,
      entrada: brDate(checkIns[0]!),
      saida: brDate(checkOuts[checkOuts.length - 1]!),
    },
    idempotencyBase: `reserva_confirmada:${reservationId}`,
    staleAt: new Date(now.getTime() + CONFIRMATION_STALE_MS),
    now,
  });
}

/** Reserva cancelada: o que ainda está na fila dela não sai mais. */
export async function cancelQueuedMessages(
  tx: TenantTx,
  tenantId: string,
  reservationId: string,
): Promise<number> {
  const { count } = await tx.messageLog.updateMany({
    where: { tenantId, reservationId, status: 'QUEUED' },
    data: { status: 'CANCELLED', lastError: 'RESERVATION_CANCELLED' },
  });
  return count;
}
