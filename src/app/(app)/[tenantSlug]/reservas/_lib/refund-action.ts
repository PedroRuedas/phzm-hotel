/**
 * Moldura das actions de reembolso (aprovar, recusar): `refunds.approve` (Dono e Gerente),
 * leitura dos formulários e a mesma tradução de erros da ficha. Fora do `actions.ts`.
 */
import { revalidatePath } from 'next/cache';

import type {
  ApproveRefundInput,
  RefundCreditInput,
  RejectRefundInput,
} from '@/modules/reservations/refunds';

import { type Guarded, runMemberAction } from '../../_lib/member-action';
import { FormReader } from '../../_lib/settings-action';
import { translateDeskError } from './desk-action';

export const NO_REFUND_PERMISSION = 'Só o gerente ou o dono podem aprovar ou recusar reembolsos.';

export async function runRefundAction<T>(
  tenantSlug: string,
  work: (requestHeaders: Headers) => Promise<T>,
): Promise<Guarded<T>> {
  const result = await runMemberAction(
    tenantSlug,
    { permission: 'refunds.approve', denied: NO_REFUND_PERMISSION, page: 'reservas' },
    work,
    (error, at) => translateDeskError(error, at),
  );
  if (result.ok) revalidatePath(`/${tenantSlug}/reservas`, 'layout');
  return result;
}

/** Aprovar: a solicitação e a forma do estorno (vazia: a do maior pagamento). */
export function readApproveRefund(form: FormData): ApproveRefundInput {
  const f = new FormReader(form);
  const method = f.text('method');
  const input = {
    requestId: f.text('requestId'),
    ...(method ? { method: method as NonNullable<ApproveRefundInput['method']> } : {}),
  };
  f.done();
  return input;
}

/** Recusar: o motivo é obrigatório (fica no histórico da reserva). */
export function readRejectRefund(form: FormData): RejectRefundInput {
  const f = new FormReader(form);
  const reason = f.text('reason');
  if (!reason) f.fail('reason', 'Conte por que o reembolso foi recusado.');
  f.done();
  return { requestId: f.text('requestId'), reason };
}

/** Devolver crédito: a reserva, o valor em reais e a forma (vazia: a do maior pagamento). */
export function readRefundCredit(form: FormData): RefundCreditInput {
  const f = new FormReader(form);
  const amount = f.money('amount', { required: true });
  if (amount === 0) f.fail('amount', 'Informe um valor maior que zero.');
  const method = f.text('method');
  f.done();
  return {
    reservationId: f.text('reservationId'),
    amount: amount ?? 0,
    ...(method ? { method: method as NonNullable<RefundCreditInput['method']> } : {}),
  };
}
