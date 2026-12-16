'use server';

import type { ActionResult, ActionState } from '@/lib/action-result';
import { setRoomStatus } from '@/modules/housekeeping/status';

import { readRoomStatus, runHousekeepingAction } from './_lib/housekeeping-action';

/** Muda o status de um quarto (avançar, voltar um passo ou Manutenção com motivo). */
export async function setRoomStatusAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  return runHousekeepingAction(tenantSlug, (h) =>
    setRoomStatus(h, tenantSlug, readRoomStatus(form)),
  );
}
