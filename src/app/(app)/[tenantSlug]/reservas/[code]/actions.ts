'use server';

import type { ActionResult, ActionState } from '@/lib/action-result';
import { formatBRL } from '@/lib/money';
import { approveRefund, rejectRefund } from '@/modules/reservations/refunds';

import { readApproveRefund, readRejectRefund, runRefundAction } from '../_lib/refund-action';

export async function approveRefundAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  const result = await runRefundAction(tenantSlug, (h) =>
    approveRefund(h, tenantSlug, readApproveRefund(form)),
  );
  if (!result.ok) return result;
  return {
    ok: true,
    at: result.at,
    message: `Reembolso aprovado. Estorno de ${formatBRL(result.value.amount)} registrado: lembre de devolver o valor ao hóspede.`,
  };
}

export async function rejectRefundAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  const result = await runRefundAction(tenantSlug, (h) =>
    rejectRefund(h, tenantSlug, readRejectRefund(form)),
  );
  return result.ok
    ? { ok: true, at: result.at, message: 'Reembolso recusado. O motivo ficou registrado.' }
    : result;
}
