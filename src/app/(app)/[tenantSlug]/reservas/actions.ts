'use server';

import { redirect } from 'next/navigation';

import type { ActionResult, ActionState } from '@/lib/action-result';
import { cancelReservation } from '@/modules/reservations/change';
import { confirmDeposit } from '@/modules/reservations/deposit';
import { createDeskReservation } from '@/modules/reservations/desk';
import { checkDeskStay, type StayCheck } from '@/modules/reservations/desk-form';
import { checkIn, checkOut, markNoShow } from '@/modules/reservations/lifecycle';
import { recordDeskPayment } from '@/modules/reservations/payments';

import type { Guarded } from '../_lib/member-action';
import { readCancel } from '../mapa/_lib/reservation-action';
import {
  readConfirmDeposit,
  readDeskReservation,
  readPayment,
  readCheckOut,
  readReservationId,
  readStayCheck,
  roomIdsOf,
  runDeskAction,
} from './_lib/desk-action';
import { CHECKED_IN, cancelledMessage, checkedOutMessage, noShowMessage } from './_lib/messages';

/** Cotação ao vivo de uma estadia da nova reserva: quartos livres e preço. Só leitura. */
export async function quoteAction(
  tenantSlug: string,
  _prev: unknown,
  form: FormData,
): Promise<Guarded<StayCheck>> {
  return runDeskAction(
    tenantSlug,
    'reservas/nova',
    (h) => checkDeskStay(h, tenantSlug, readStayCheck(form)),
    { revalidate: false },
  );
}

export async function createReservationAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  const result = await runDeskAction(
    tenantSlug,
    'reservas/nova',
    (h) => createDeskReservation(h, tenantSlug, readDeskReservation(form)),
    { roomIds: roomIdsOf(form) },
  );
  if (!result.ok) return result;
  // Fora do try da moldura: o redirect nunca vira erro traduzido.
  redirect(`/${encodeURIComponent(tenantSlug)}/reservas/${result.value.code}`);
}

export async function recordPaymentAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  const result = await runDeskAction(tenantSlug, 'reservas', (h) =>
    recordDeskPayment(h, tenantSlug, readPayment(form)),
  );
  if (!result.ok) return result;
  const message = result.value.overpaid
    ? 'Pagamento registrado. O valor passou do saldo: o hóspede ficou com crédito.'
    : 'Pagamento registrado.';
  return { ok: true, at: result.at, message };
}

export async function cancelFromFolioAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  const result = await runDeskAction(tenantSlug, 'reservas', (h) =>
    cancelReservation(h, tenantSlug, readCancel(form)),
  );
  return result.ok ? { ok: true, at: result.at, message: cancelledMessage(result.value) } : result;
}

export async function confirmDepositAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  const result = await runDeskAction(tenantSlug, 'reservas', (h) =>
    confirmDeposit(h, tenantSlug, readConfirmDeposit(form)),
  );
  if (!result.ok) return result;
  const message = result.value.reactivated
    ? 'Sinal confirmado. A reserva tinha expirado e voltou: o quarto está garantido de novo.'
    : 'Sinal confirmado. A reserva está confirmada.';
  return { ok: true, at: result.at, message };
}

export async function checkInAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  const result = await runDeskAction(tenantSlug, 'reservas', (h) =>
    checkIn(h, tenantSlug, readReservationId(form)),
  );
  return result.ok ? { ok: true, at: result.at, message: CHECKED_IN } : result;
}

export async function checkOutAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  const result = await runDeskAction(tenantSlug, 'reservas', (h) =>
    checkOut(h, tenantSlug, readCheckOut(form)),
  );
  return result.ok ? { ok: true, at: result.at, message: checkedOutMessage(result.value) } : result;
}

export async function markNoShowAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  const result = await runDeskAction(tenantSlug, 'reservas', (h) =>
    markNoShow(h, tenantSlug, readReservationId(form)),
  );
  return result.ok ? { ok: true, at: result.at, message: noShowMessage(result.value) } : result;
}
