/**
 * Moldura das actions do mapa (mover, cancelar, bloquear): `reservations.write`, leitura do
 * formulário e tradução de cada erro de domínio para pt-BR. Fora do `actions.ts`.
 */
import { revalidatePath } from 'next/cache';
import { ZodError } from 'zod';

import type { ActionResult } from '@/lib/action-result';
import type { CancelReservationInput } from '@/modules/reservations/change';
import { InvalidStayError } from '@/modules/rates/quote';
import { ExternalBlockError } from '@/modules/reservations/blocks';
import { RoomInactiveError, RoomUnavailableError } from '@/modules/reservations/occupancy';
import {
  RefundChangedError,
  RefundExceedsPaidError,
  RefundRequestDecidedError,
} from '@/modules/reservations/refunds';
import {
  InvalidTransitionError,
  MinStayError,
  RatePlanInactiveError,
  ReservationConflictError,
} from '@/modules/reservations/shared';
import { ForbiddenError, NotFoundError } from '@/server/auth/errors';

import { type ActionFailure, type Guarded, runMemberAction } from '../../_lib/member-action';
import { FormInputError, FormReader } from '../../_lib/settings-action';
import { ROOM_TAKEN, minStayMessage } from '../../reservas/_lib/messages';

export const NO_PERMISSION = 'Você não tem permissão para mudar reservas.';
const CHECK_FIELDS = 'Confira os campos destacados.';
const GENERIC = 'Não foi possível salvar agora. Atualize a página e tente de novo.';
const NOT_FOUND = 'Não encontramos essa reserva ou bloqueio. Atualize o mapa.';
const EXTERNAL_BLOCK = 'Este bloqueio vem de um calendário externo e sai sozinho na sincronização.';
const DATE = 'Informe a data.';

/** Mensagens por campo para falhas do Zod que não são `custom` (estas já vêm em pt-BR). */
const FIELD_MESSAGES: Record<string, string> = {
  roomId: 'Escolha o quarto.',
  checkIn: DATE,
  checkOut: DATE,
  startDate: DATE,
  endDate: DATE,
  reason: 'O motivo pode ter até 500 caracteres.',
  refundMethod: 'Escolha a forma do estorno.',
};

/** Erros de domínio cuja mensagem já é a frase para a recepção. */
const SELF_EXPLAINING = [
  RoomInactiveError,
  InvalidTransitionError,
  RatePlanInactiveError,
  ReservationConflictError,
  InvalidStayError,
  RefundRequestDecidedError,
  RefundExceedsPaidError,
  RefundChangedError,
];

function fromZod(error: ZodError): Record<string, string> {
  const fieldErrors: Record<string, string> = {};
  for (const issue of error.issues) {
    const key = String(issue.path[0] ?? '');
    const message = issue.code === 'custom' ? issue.message : FIELD_MESSAGES[key];
    if (message) fieldErrors[key] ??= message;
  }
  return fieldErrors;
}

export function translateReservationError(error: unknown, at: number): ActionFailure {
  if (error instanceof FormInputError) {
    return { ok: false, at, error: CHECK_FIELDS, fieldErrors: error.fieldErrors };
  }
  if (error instanceof ZodError) {
    const fieldErrors = fromZod(error);
    return Object.keys(fieldErrors).length > 0
      ? { ok: false, at, error: CHECK_FIELDS, fieldErrors }
      : { ok: false, at, error: GENERIC };
  }
  if (error instanceof RoomUnavailableError) return { ok: false, at, error: ROOM_TAKEN };
  // A mesma frase do balcão e da cotação ao vivo, de uma fonte só.
  if (error instanceof MinStayError) {
    return { ok: false, at, error: minStayMessage(error.minStay) };
  }
  // O valor certo está na mensagem; o campo `expectedRefund` (oculto) faz a tela oferecer a
  // ficha (no mapa) ou recarregar a prévia (na ficha). Sem campo visível, sobe para o alerta.
  if (error instanceof RefundChangedError) {
    return { ok: false, at, error: error.message, fieldErrors: { expectedRefund: error.message } };
  }
  if (SELF_EXPLAINING.some((kind) => error instanceof kind)) {
    return { ok: false, at, error: (error as Error).message };
  }
  if (error instanceof NotFoundError) {
    // O padrão é genérico; as mensagens próprias (ex.: tipo sem plano ativo) já são pt-BR.
    const own = error.message !== new NotFoundError().message;
    return { ok: false, at, error: own ? error.message : NOT_FOUND };
  }
  if (error instanceof ExternalBlockError) return { ok: false, at, error: EXTERNAL_BLOCK };
  // O serviço autoriza de novo: papel mudado entre a guarda e a escrita.
  if (error instanceof ForbiddenError) return { ok: false, at, error: NO_PERMISSION };
  console.error('mapa: falha inesperada', error);
  return { ok: false, at, error: GENERIC };
}

/**
 * Roda `work` com `reservations.write`. Em sucesso revalida o mapa, a não ser que a action
 * só leia (`revalidate: false`, ex.: a prévia de mover).
 */
export async function runReservationAction<T>(
  tenantSlug: string,
  work: (requestHeaders: Headers) => Promise<T>,
  { revalidate = true }: { revalidate?: boolean } = {},
): Promise<Guarded<T>> {
  const result = await runMemberAction(
    tenantSlug,
    { permission: 'reservations.write', denied: NO_PERMISSION, page: 'mapa' },
    work,
    translateReservationError,
  );
  if (result.ok && revalidate) revalidatePath(`/${tenantSlug}/mapa`);
  return result;
}

/** Variante para formulários: sucesso vira `{ ok, message }`. */
export async function runReservationForm(
  tenantSlug: string,
  success: string,
  work: (requestHeaders: Headers) => Promise<unknown>,
): Promise<ActionResult> {
  const result = await runReservationAction(tenantSlug, work);
  return result.ok ? { ok: true, at: result.at, message: success } : result;
}

/** Lê um campo de data obrigatório (formato conferido pelo serviço). */
function date(f: FormReader, name: string): string {
  const value = f.text(name);
  if (!value) f.fail(name, DATE);
  return value;
}

type RefundMethod = NonNullable<CancelReservationInput['refundMethod']>;

/**
 * Reembolso confirmado na tela (centavos inteiros, campo oculto). Ausente ou malformado
 * conta como "não confirmado": o serviço recusa com o valor certo se houver reembolso.
 */
function expectedRefundOf(raw: string): { expectedRefund?: number } {
  return /^\d{1,10}$/.test(raw) ? { expectedRefund: Number(raw) } : {};
}

export function readMove(form: FormData) {
  const f = new FormReader(form);
  const input = {
    stayId: f.text('stayId'),
    roomId: f.text('roomId'),
    checkIn: date(f, 'checkIn'),
    checkOut: date(f, 'checkOut'),
  };
  if (!input.roomId) f.fail('roomId', FIELD_MESSAGES.roomId!);
  f.done();
  return input;
}

export function readBlock(form: FormData) {
  const f = new FormReader(form);
  const input = {
    roomId: f.text('roomId'),
    startDate: date(f, 'startDate'),
    endDate: date(f, 'endDate'),
    reason: f.text('reason'),
  };
  if (!input.roomId) f.fail('roomId', FIELD_MESSAGES.roomId!);
  f.done();
  return input;
}

/** Cancelar: motivo, "Cancelado pelo hotel" (100% de volta) e a forma do estorno. */
export function readCancel(form: FormData) {
  const f = new FormReader(form);
  const refundMethod = f.text('refundMethod');
  return {
    reservationId: f.text('reservationId'),
    reason: f.text('reason'),
    byHotel: f.checked('byHotel'),
    ...(refundMethod ? { refundMethod: refundMethod as RefundMethod } : {}),
    ...expectedRefundOf(f.text('expectedRefund')),
  };
}
