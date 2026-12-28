/**
 * Moldura das actions de reservas (nova reserva, cotação ao vivo, pagamento, cancelar pela
 * ficha): `reservations.write`, leitura dos formulários e tradução dos erros. Fora do
 * `actions.ts`. Reaproveita a tradução do mapa e só acrescenta o que é desta tela: campos
 * aninhados (`guest.name`, `stays.0.roomId`), estadia mínima e quarto ocupado por estadia.
 */
import { revalidatePath } from 'next/cache';
import { ZodError } from 'zod';

import { normalizeBrPhone } from '@/lib/phone';
import {
  type ConfirmDepositInput,
  LateDepositGuestAnonymizedError,
  LateDepositPastCheckInError,
  LateDepositRoomTakenError,
} from '@/modules/reservations/deposit';
import type { DeskReservationInput } from '@/modules/reservations/desk';
import { ReservationCodeExhaustedError } from '@/modules/reservations/desk';
import { MAX_STAYS } from '@/modules/reservations/limits';
import { RoomInactiveError, RoomUnavailableError } from '@/modules/reservations/occupancy';
import type { CheckOutInput } from '@/modules/reservations/lifecycle';
import type { DeskPaymentInput } from '@/modules/reservations/payments';
import { RefundChangedError } from '@/modules/reservations/refunds';
import { MinStayError } from '@/modules/reservations/shared';
import { NotFoundError } from '@/server/auth/errors';

import { type ActionFailure, type Guarded, runMemberAction } from '../../_lib/member-action';
import { FormInputError, FormReader } from '../../_lib/settings-action';
import { NO_PERMISSION, translateReservationError } from '../../mapa/_lib/reservation-action';
import { ROOM_TAKEN, minStayMessage } from './messages';

const CHECK_FIELDS = 'Confira os campos destacados.';
const DATE = 'Informe a data.';
const PENDING_REASON = 'Escreva o motivo da pendência, de 3 a 200 caracteres.';
export const PHONE = 'Informe o WhatsApp com DDD, como (11) 98765-4321.';
/** Quarto, tipo ou plano sumiu do hotel (ou desativou) entre abrir a tela e salvar. */
export const OPTION_GONE = 'Esse quarto ou plano não está mais disponível. Atualize a página.';

/** Mensagens por campo (último trecho do caminho) para falhas do Zod que não são `custom`. */
const FIELD_MESSAGES: Record<string, string> = {
  name: 'Informe o nome do hóspede.',
  email: 'Informe um e-mail válido, como nome@exemplo.com.',
  phone: PHONE,
  notes: 'As observações podem ter até 2000 caracteres.',
  roomTypeId: 'Escolha o tipo de quarto.',
  roomId: 'Escolha o quarto.',
  ratePlanId: 'Escolha o plano.',
  checkIn: DATE,
  checkOut: DATE,
  adults: 'Informe de 1 a 20 adultos.',
  children: 'Informe de 0 a 20 crianças.',
  amount: 'Informe um valor maior que zero.',
  method: 'Escolha a forma de pagamento.',
  kind: 'Escolha o tipo do pagamento.',
  reason: 'O motivo pode ter até 500 caracteres.',
  pendingReason: PENDING_REASON,
};

function fromZod(error: ZodError): Record<string, string> {
  const fieldErrors: Record<string, string> = {};
  for (const issue of error.issues) {
    const key = issue.path.map(String).join('.');
    const last = String(issue.path.at(-1) ?? '');
    const message = issue.code === 'custom' ? issue.message : FIELD_MESSAGES[last];
    if (message) fieldErrors[key] ??= message;
  }
  return fieldErrors;
}

/** Campos `stays.N.<campo>` das estadias com esse quarto. */
function staysWithRoom(roomIds: readonly string[], roomId: string, field: string, message: string) {
  const fieldErrors: Record<string, string> = {};
  roomIds.forEach((id, i) => {
    if (id === roomId) fieldErrors[`stays.${i}.${field}`] = message;
  });
  return fieldErrors;
}

/**
 * Traduz o erro para a tela. `roomIds` (na ordem das estadias) liga quarto ocupado ou
 * desativado ao campo da estadia certa; com uma estadia só, a estadia mínima vai na saída.
 */
export function translateDeskError(
  error: unknown,
  at: number,
  roomIds: readonly string[] = [],
): ActionFailure {
  if (error instanceof ZodError) {
    const fieldErrors = fromZod(error);
    if (Object.keys(fieldErrors).length > 0) {
      return { ok: false, at, error: CHECK_FIELDS, fieldErrors };
    }
  }
  if (error instanceof MinStayError) {
    const message = minStayMessage(error.minStay);
    return roomIds.length === 1
      ? { ok: false, at, error: message, fieldErrors: { 'stays.0.checkOut': message } }
      : { ok: false, at, error: message };
  }
  if (error instanceof RoomUnavailableError) {
    const fieldErrors = staysWithRoom(roomIds, error.roomId, 'roomId', ROOM_TAKEN);
    return { ok: false, at, error: ROOM_TAKEN, fieldErrors };
  }
  if (error instanceof RoomInactiveError) {
    const fieldErrors = staysWithRoom(roomIds, error.roomId, 'roomId', error.message);
    return { ok: false, at, error: error.message, fieldErrors };
  }
  if (
    error instanceof LateDepositRoomTakenError ||
    error instanceof LateDepositPastCheckInError ||
    error instanceof LateDepositGuestAnonymizedError
  ) {
    return { ok: false, at, error: error.message };
  }
  // Mesma resposta do mapa (com o campo oculto que a ficha usa para recarregar a prévia).
  if (error instanceof RefundChangedError) return translateReservationError(error, at);
  if (error instanceof ReservationCodeExhaustedError) {
    return { ok: false, at, error: error.message };
  }
  if (error instanceof NotFoundError) {
    // O padrão do mapa fala de "reserva ou bloqueio"; aqui o que some é quarto ou plano.
    // Mensagens próprias (ex.: tipo sem plano ativo) já são pt-BR e ficam.
    const own = error.message !== new NotFoundError().message;
    return { ok: false, at, error: own ? error.message : OPTION_GONE };
  }
  return translateReservationError(error, at);
}

/**
 * Roda `work` com `reservations.write`. Em sucesso revalida o mapa e as telas de reservas,
 * a não ser que a action só leia (`revalidate: false`, ex.: a cotação ao vivo).
 */
export async function runDeskAction<T>(
  tenantSlug: string,
  page: string,
  work: (requestHeaders: Headers) => Promise<T>,
  { revalidate = true, roomIds = [] }: { revalidate?: boolean; roomIds?: readonly string[] } = {},
): Promise<Guarded<T>> {
  const result = await runMemberAction(
    tenantSlug,
    { permission: 'reservations.write', denied: NO_PERMISSION, page },
    work,
    (error, at) => translateDeskError(error, at, roomIds),
  );
  if (result.ok && revalidate) {
    revalidatePath(`/${tenantSlug}/mapa`);
    revalidatePath(`/${tenantSlug}/reservas`, 'layout');
  }
  return result;
}

/** Índices das estadias presentes no formulário (`stays.N.roomTypeId`), na ordem. */
export function stayIndexes(form: FormData): number[] {
  const found: number[] = [];
  for (let i = 0; i < MAX_STAYS; i++) {
    if (form.has(`stays.${i}.roomTypeId`)) found.push(i);
  }
  return found;
}

function requiredDate(f: FormReader, name: string): string {
  const value = f.text(name);
  if (!value) f.fail(name, DATE);
  return value;
}

/**
 * Nova reserva: hóspede (nome, WhatsApp digitado no jeito brasileiro e normalizado para
 * E.164, e-mail) e as estadias. Campos em falta viram erros por campo antes do serviço.
 * As estadias são renumeradas a partir de 0 (os erros do serviço usam a posição).
 */
export function readDeskReservation(form: FormData): DeskReservationInput {
  const f = new FormReader(form);
  const name = f.text('guest.name');
  if (!name) f.fail('guest.name', FIELD_MESSAGES.name!);
  const rawPhone = f.text('guest.phone');
  const phone = rawPhone ? normalizeBrPhone(rawPhone) : undefined;
  if (phone === null) f.fail('guest.phone', PHONE);

  const stays = stayIndexes(form).map((i, position) => {
    if (i !== position) throw new FormInputError({ stays: 'Atualize a página e tente de novo.' });
    const key = (field: string) => `stays.${i}.${field}`;
    const roomId = f.text(key('roomId'));
    if (!roomId) f.fail(key('roomId'), FIELD_MESSAGES.roomId!);
    const ratePlanId = f.text(key('ratePlanId'));
    if (!ratePlanId) f.fail(key('ratePlanId'), FIELD_MESSAGES.ratePlanId!);
    return {
      roomId,
      ratePlanId,
      checkIn: requiredDate(f, key('checkIn')),
      checkOut: requiredDate(f, key('checkOut')),
      adults: f.int(key('adults'), FIELD_MESSAGES.adults!),
      children: f.int(key('children'), FIELD_MESSAGES.children!),
    };
  });
  if (stays.length === 0) f.fail('stays', 'Inclua ao menos uma estadia.');
  f.done();
  return {
    guest: { name, phone: phone ?? undefined, email: f.text('guest.email') },
    stays,
    notes: f.text('notes'),
    awaitDeposit: f.checked('awaitDeposit'),
    whatsappOptIn: f.checked('whatsappOptIn'),
  };
}

/** A estadia 0 da cotação ao vivo (mesmos nomes de campo do formulário). */
export function readStayCheck(form: FormData) {
  const f = new FormReader(form);
  const roomId = f.text('stays.0.roomId');
  const ratePlanId = f.text('stays.0.ratePlanId');
  const input = {
    roomTypeId: f.text('stays.0.roomTypeId'),
    ...(roomId ? { roomId } : {}),
    ...(ratePlanId ? { ratePlanId } : {}),
    checkIn: requiredDate(f, 'stays.0.checkIn'),
    checkOut: requiredDate(f, 'stays.0.checkOut'),
    adults: f.int('stays.0.adults', FIELD_MESSAGES.adults!),
    children: f.int('stays.0.children', FIELD_MESSAGES.children!),
  };
  f.done();
  return input;
}

/** Pagamento: forma, tipo e valor em reais (centavos para o serviço). */
export function readPayment(form: FormData): DeskPaymentInput {
  const f = new FormReader(form);
  const amount = f.money('amount', { required: true });
  if (amount === 0) f.fail('amount', FIELD_MESSAGES.amount!);
  const input = {
    reservationId: f.text('reservationId'),
    method: f.text('method') as DeskPaymentInput['method'],
    kind: f.text('kind') as DeskPaymentInput['kind'],
    amount: amount ?? 0,
  };
  f.done();
  return input;
}

/** Confirmar o sinal: forma e valor em reais (vazio: o sinal combinado na reserva). */
export function readConfirmDeposit(form: FormData): ConfirmDepositInput {
  const f = new FormReader(form);
  const amount = f.money('amount', { required: false });
  if (amount === 0) f.fail('amount', FIELD_MESSAGES.amount!);
  const input = {
    reservationId: f.text('reservationId'),
    method: f.text('method') as ConfirmDepositInput['method'],
    ...(amount ? { amount } : {}),
  };
  f.done();
  return input;
}

/** Quartos das estadias do formulário, na ordem (para ligar erros à estadia). */
export function roomIdsOf(form: FormData): string[] {
  return stayIndexes(form).map((i) => {
    const value = form.get(`stays.${i}.roomId`);
    return typeof value === 'string' ? value : '';
  });
}

/** Check-in, check-out e no-show: só a reserva (o serviço valida o id). */
export function readReservationId(form: FormData): { reservationId: string } {
  return { reservationId: new FormReader(form).text('reservationId') };
}

/**
 * Check-out: a reserva, a escolha "Cobrar as noites não usadas?" (`nao` = não cobrar; sem o
 * campo, cobra) e o motivo da pendência, que só o formulário do gerente traz.
 */
export function readCheckOut(form: FormData): CheckOutInput {
  const f = new FormReader(form);
  const hasReason = form.has('pendingReason');
  const pendingReason = f.text('pendingReason');
  if (hasReason && (pendingReason.length < 3 || pendingReason.length > 200)) {
    f.fail('pendingReason', PENDING_REASON);
  }
  f.done();
  return {
    reservationId: f.text('reservationId'),
    chargeUnusedNights: f.text('chargeUnusedNights') !== 'nao',
    ...(hasReason ? { pendingReason } : {}),
  };
}
