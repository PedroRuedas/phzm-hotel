'use server';

import type { ActionResult, ActionState } from '@/lib/action-result';
import { createBlock, removeBlock } from '@/modules/reservations/blocks';
import {
  cancelReservation,
  moveStay,
  previewMove,
  type MovePreview,
} from '@/modules/reservations/change';

import type { Guarded } from '../_lib/member-action';
import { cancelledMessage } from '../reservas/_lib/messages';
import { FormReader } from '../_lib/settings-action';
import {
  readBlock,
  readCancel,
  readMove,
  runReservationAction,
  runReservationForm,
} from './_lib/reservation-action';

/** Prévia de mover/estender: preço antigo, novo, diferença e se o quarto está livre. */
export async function previewMoveAction(
  tenantSlug: string,
  _prev: unknown,
  form: FormData,
): Promise<Guarded<MovePreview>> {
  // Só leitura: não revalida o mapa (cada mudança de campo no diálogo chama esta action).
  return runReservationAction(tenantSlug, (h) => previewMove(h, tenantSlug, readMove(form)), {
    revalidate: false,
  });
}

export async function moveStayAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  return runReservationForm(tenantSlug, 'Reserva movida.', (h) =>
    moveStay(h, tenantSlug, readMove(form)),
  );
}

export async function cancelReservationAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  const result = await runReservationAction(tenantSlug, (h) =>
    cancelReservation(h, tenantSlug, readCancel(form)),
  );
  return result.ok ? { ok: true, at: result.at, message: cancelledMessage(result.value) } : result;
}

export async function createBlockAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  return runReservationForm(tenantSlug, 'Quarto bloqueado.', (h) =>
    createBlock(h, tenantSlug, readBlock(form)),
  );
}

export async function removeBlockAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  return runReservationForm(tenantSlug, 'Bloqueio removido.', (h) =>
    removeBlock(h, tenantSlug, { blockId: new FormReader(form).text('blockId') }),
  );
}
