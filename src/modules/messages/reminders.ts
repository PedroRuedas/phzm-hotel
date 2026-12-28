/**
 * Avisos automáticos por data (spec 5B §5.5.7): o lembrete de chegada (ou o link da ficha) dias
 * antes da entrada e a avaliação no dia seguinte à saída. Quem chama é o job
 * `messages.reminders`, de hora em hora; aqui só se grava a caixa de saída
 * (`enqueueGuestMessage`), nunca se chama a Meta.
 *
 * - Só a partir das 10h do hotel (hora ≥ 10: o worker fora às 10h não perde o dia) e nunca com
 *   o hotel suspenso.
 * - Lembrete para reservas `CONFIRMED` com a primeira entrada em hoje + `reminderDaysBefore`, com
 *   a chave `lembrete:<reservationId>:<entrada>:<canal>` para `lembrete_checkin` e para o
 *   `pre_checkin` automático: rodar de novo não duplica nem gira o link.
 * - Avaliação (`pos_estadia_avaliacao`, só WhatsApp) para as saídas de ontem, com a avaliação
 *   ligada e o link preenchido.
 * - Cada reserva numa transação: um erro numa não para as outras.
 */
import { getBrand } from '@/brands/registry';
import { addDays, fromDbDate, startOfDayIn, todayIn, type LocalDate } from '@/lib/dates';
import { isPanelLocked } from '@/modules/billing/gates';
import { fichaStatus } from '@/modules/guests/ficha-rules';
import { loadFnrhDomains } from '@/modules/guests/fnrh-domains';
import { issuePrecheckinToken } from '@/modules/guests/precheckin';
import { reservationGuests } from '@/modules/guests/reservation-guests';
import { lockReservation } from '@/modules/reservations/shared';
import { getMessageSettings } from '@/modules/settings/settings';
import { withTenant, type TenantTx } from '@/server/db/tenant';

import { brDate, enqueueGuestMessage, firstNameOf, guestMessageChannels } from './enqueue';
import { BUTTON_PARAM, DEFAULT_ARRIVAL_INSTRUCTIONS } from './templates';

/** A partir desta hora local o job enfileira (§5.5.7). */
export const REMINDER_FROM_HOUR = 10;
/** Link de pré-check-in mais novo que isto é reaproveitado (a recepção pode tê-lo mandado). */
export const REUSE_LINK_MS = 72 * 3_600_000;

export type ReminderChoice = 'lembrete_checkin' | 'pre_checkin_existing' | 'pre_checkin_new';

export interface ReminderChoiceInput {
  fichaComplete: boolean;
  precheckinSubmitted: boolean;
  /** O link de pré-check-in atual (não enviado), ou `null` sem link. */
  link: { issuedAt: Date; expiresAt: Date } | null;
  now: Date;
}

/**
 * Qual aviso sai dias antes da chegada:
 * - ficha do principal completa, ou pré-check-in já enviado → `lembrete_checkin`;
 * - ficha incompleta com link vigente emitido há menos de 72 h → `pre_checkin_existing` (sai o
 *   `lembrete_checkin`, sem girar o token, que a recepção pode ter mandado à mão);
 * - senão → `pre_checkin_new` (emite link novo e manda `pre_checkin`).
 */
export function chooseReminder(i: ReminderChoiceInput): ReminderChoice {
  if (i.fichaComplete || i.precheckinSubmitted) return 'lembrete_checkin';
  const link = i.link;
  if (
    link &&
    link.expiresAt.getTime() > i.now.getTime() &&
    i.now.getTime() - link.issuedAt.getTime() < REUSE_LINK_MS
  ) {
    return 'pre_checkin_existing';
  }
  return 'pre_checkin_new';
}

/** Hora (0–23) de `now` no fuso do hotel. */
export function localHourIn(timezone: string, now: Date): number {
  const hour = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    hour: '2-digit',
    hourCycle: 'h23',
  })
    .formatToParts(now)
    .find((p) => p.type === 'hour')?.value;
  return Number(hour ?? '0');
}

/** O que o hotel diz em todos os avisos da passada. */
interface HotelFacts {
  tenantId: string;
  slug: string;
  hotelName: string;
  timezone: string;
  checkInTime: string;
  arrivalInstructions: string | null;
  today: LocalDate;
  now: Date;
}

/** Nada foi para a fila depois de emitir o link: a transação volta (o link anterior fica). */
class NothingQueued extends Error {
  constructor() {
    super('NOTHING_QUEUED');
    this.name = 'NothingQueued';
  }
}

const GUEST_FICHA_SELECT = {
  name: true,
  phone: true,
  email: true,
  nationalityCountry: true,
  residenceCountry: true,
  gender: true,
  birthDate: true,
  cpfEnc: true,
  documentType: true,
  documentNumberEnc: true,
  zipCode: true,
  street: true,
  number: true,
  district: true,
  cityCode: true,
  guardianDocumentEnc: true,
  anonymizedAt: true,
} as const;

/**
 * Lembrete de uma reserva, na transação do chamador. Trava a reserva antes de olhar a fila: duas
 * passadas ao mesmo tempo não emitem dois links. Devolve quantas linhas entraram.
 */
async function queueReminder(
  tx: TenantTx,
  hotel: HotelFacts,
  reservationId: string,
  checkIn: LocalDate,
): Promise<number> {
  const { tenantId, now } = hotel;
  const { status } = await lockReservation(tx, tenantId, reservationId);
  if (status !== 'CONFIRMED') return 0;
  const base = `lembrete:${reservationId}:${checkIn}`;
  const already = await tx.messageLog.count({
    where: { tenantId, idempotencyKey: { startsWith: `${base}:` } },
  });
  if (already > 0) return 0;

  const r = await tx.reservation.findUniqueOrThrow({
    where: { tenantId_id: { tenantId, id: reservationId } },
    select: {
      guestId: true,
      travelReason: true,
      transportMode: true,
      guest: { select: GUEST_FICHA_SELECT },
      preCheckins: { take: 1, select: { issuedAt: true, expiresAt: true, submittedAt: true } },
    },
  });
  if (r.guest.anonymizedAt) return 0;
  const primary = (await reservationGuests(tx, tenantId, reservationId)).find((g) => g.isPrimary);
  const domains = await loadFnrhDomains(tx);
  const ficha = fichaStatus(
    { ...r.guest, guardianGuestId: primary?.guardianGuestId ?? null },
    r,
    checkIn,
    domains,
  );
  const link = r.preCheckins[0] ?? null;
  const choice = chooseReminder({
    fichaComplete: ficha.complete,
    precheckinSubmitted: Boolean(link?.submittedAt),
    link: link && !link.submittedAt ? { issuedAt: link.issuedAt, expiresAt: link.expiresAt } : null,
    now,
  });

  const common = {
    reservationId,
    guestId: r.guestId,
    idempotencyBase: base,
    // Velho a partir da meia-noite da entrada, no fuso do hotel (§5.5.5).
    staleAt: startOfDayIn(hotel.timezone, checkIn),
    now,
  };
  const nome = firstNameOf(r.guest.name);
  const entrada = brDate(checkIn);

  if (choice !== 'pre_checkin_new') {
    const result = await enqueueGuestMessage(tx, tenantId, {
      ...common,
      template: 'lembrete_checkin',
      params: {
        nome,
        hotel: hotel.hotelName,
        entrada,
        hora: hotel.checkInTime,
        instrucoes: hotel.arrivalInstructions || DEFAULT_ARRIVAL_INSTRUCTIONS,
      },
    });
    return result.queued.length;
  }

  // Sem canal, girar o link só invalidaria o que a recepção mandou à mão.
  const channels = await guestMessageChannels(tx, tenantId, r.guestId, 'pre_checkin');
  if (channels.length === 0) return 0;
  const { token } = await issuePrecheckinToken(tx, tenantId, reservationId, now);
  const result = await enqueueGuestMessage(tx, tenantId, {
    ...common,
    template: 'pre_checkin',
    params: { nome, hotel: hotel.hotelName, entrada, [BUTTON_PARAM]: token },
  });
  if (result.queued.length === 0) throw new NothingQueued();
  return result.queued.length;
}

/** Avaliação pós-estadia de uma reserva (só WhatsApp, pela regra dos canais). */
async function queueReview(tx: TenantTx, hotel: HotelFacts, reservationId: string) {
  const { tenantId, now } = hotel;
  const r = await tx.reservation.findFirst({
    where: { tenantId, id: reservationId, status: 'CHECKED_OUT' },
    select: { guestId: true, guest: { select: { name: true } } },
  });
  if (!r) return 0;
  const result = await enqueueGuestMessage(tx, tenantId, {
    template: 'pos_estadia_avaliacao',
    reservationId,
    guestId: r.guestId,
    params: {
      nome: firstNameOf(r.guest.name),
      hotel: hotel.hotelName,
      [BUTTON_PARAM]: hotel.slug,
    },
    idempotencyBase: `pos_estadia_avaliacao:${reservationId}`,
    // Depois do dia seguinte à saída, o "obrigado" perdeu a hora.
    staleAt: startOfDayIn(hotel.timezone, addDays(hotel.today, 1)),
    now,
  });
  return result.queued.length;
}

/** Uma reserva por vez, cada uma na sua transação; erro inesperado vai ao log só com o código. */
async function perReservation(
  tenantId: string,
  run: (tx: TenantTx) => Promise<number>,
): Promise<number> {
  try {
    return await withTenant(tenantId, run);
  } catch (error) {
    if (error instanceof NothingQueued) return 0;
    console.error(
      JSON.stringify({ event: 'messages.reminder_failed', tenantId, code: codeOf(error) }),
    );
    return 0;
  }
}

/** Só o nome da classe do erro: a mensagem pode ter dado pessoal. */
function codeOf(error: unknown): string {
  return error instanceof Error ? error.name.slice(0, 64) : 'UNEXPECTED';
}

/**
 * Enfileira os avisos do dia de um hotel. `0` antes das 10h locais, com o hotel suspenso ou com
 * tudo desligado. Devolve quantas linhas entraram na fila.
 */
export async function queueTenantReminders(tenantId: string, now: Date): Promise<number> {
  const plan = await withTenant(tenantId, async (tx) => {
    const tenant = await tx.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: {
        slug: true,
        name: true,
        brandKey: true,
        timezone: true,
        checkInTime: true,
        status: true,
      },
    });
    if (isPanelLocked(tenant.status)) return null;
    if (localHourIn(tenant.timezone, now) < REMINDER_FROM_HOUR) return null;
    const settings = await getMessageSettings(tx, tenantId);
    const today = todayIn(tenant.timezone, now);
    const hotel: HotelFacts = {
      tenantId,
      slug: tenant.slug,
      hotelName: getBrand(tenant.brandKey)?.displayName ?? tenant.name,
      timezone: tenant.timezone,
      checkInTime: tenant.checkInTime,
      arrivalInstructions: settings.arrivalInstructions,
      today,
      now,
    };

    const arrivals = settings.reminderEnabled
      ? await tx.$queryRaw<{ id: string; check_in: Date }[]>`
          select r.id, min(s.check_in) as check_in
            from reservation r
            join stay s on s.tenant_id = r.tenant_id and s.reservation_id = r.id
           where r.tenant_id = ${tenantId}::uuid
             and r.status::text = 'CONFIRMED'
           group by r.id
          having min(s.check_in) = ${addDays(today, settings.reminderDaysBefore)}::date`
      : [];

    // Saída de ontem: a hora do check-out, quando gravada; senão a última data de saída.
    const yesterday = addDays(today, -1);
    const departures =
      settings.reviewEnabled && settings.reviewUrl
        ? await tx.$queryRaw<{ id: string }[]>`
            select r.id
              from reservation r
              join stay s on s.tenant_id = r.tenant_id and s.reservation_id = r.id
             where r.tenant_id = ${tenantId}::uuid
               and r.status::text = 'CHECKED_OUT'
             group by r.id
            having coalesce((r.checked_out_at at time zone ${tenant.timezone})::date,
                            max(s.check_out)) = ${yesterday}::date`
        : [];
    return { hotel, arrivals, departures };
  });
  if (!plan) return 0;

  let queued = 0;
  for (const a of plan.arrivals) {
    const checkIn = fromDbDate(a.check_in);
    queued += await perReservation(tenantId, (tx) => queueReminder(tx, plan.hotel, a.id, checkIn));
  }
  for (const d of plan.departures) {
    queued += await perReservation(tenantId, (tx) => queueReview(tx, plan.hotel, d.id));
  }
  return queued;
}
