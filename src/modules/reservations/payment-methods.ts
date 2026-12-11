/**
 * Formas de pagamento que o balcão lança à mão (o `PIX_MP` chega pelo provedor). Sem
 * dependência de servidor: o serviço (`payments.ts`) e os formulários usam a mesma lista.
 */
import type { PaymentKind, PaymentMethod, PaymentStatus } from '@/generated/prisma/enums';

export const DESK_PAYMENT_METHODS = ['CASH', 'CARD_DESK', 'PIX_MANUAL', 'TRANSFER'] as const;

/** Todas as formas: um estorno pode sair pela forma que entrou, inclusive o Pix do MP. */
export const ALL_PAYMENT_METHODS = [
  'PIX_MANUAL',
  'PIX_MP',
  'CASH',
  'CARD_DESK',
  'TRANSFER',
] as const satisfies readonly PaymentMethod[];

interface PaymentLike {
  kind: PaymentKind;
  method: PaymentMethod;
  status: PaymentStatus;
  amount: number;
  createdAt: Date;
}

/**
 * O Pix do MP só pode ser estornado quando suas origens cobrem o valor inteiro.
 */
export function canRefundViaMp(amount: number, mpRefundable: number): boolean {
  return amount > 0 && mpRefundable >= amount;
}

/** Forma do maior pagamento aprovado dentre os métodos disponíveis; no empate, o mais antigo. */
export function refundMethodFor(
  payments: readonly PaymentLike[],
  amount = 0,
  mpRefundable = 0,
): PaymentMethod {
  let best: PaymentLike | null = null;
  for (const p of payments) {
    if (p.status !== 'APPROVED' || p.kind === 'REFUND') continue;
    if (p.method === 'PIX_MP' && !canRefundViaMp(amount, mpRefundable)) continue;
    if (
      !best ||
      p.amount > best.amount ||
      (p.amount === best.amount && p.createdAt < best.createdAt)
    ) {
      best = p;
    }
  }
  return best?.method ?? 'PIX_MANUAL';
}
