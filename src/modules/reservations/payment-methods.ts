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
 * Forma padrão do estorno: a do maior pagamento aprovado (estorno não conta); no empate, a
 * do mais antigo. Sem pagamento, `null`. Regra única do serviço e da tela.
 */
export function refundMethodFor(payments: readonly PaymentLike[]): PaymentMethod | null {
  let best: PaymentLike | null = null;
  for (const p of payments) {
    if (p.status !== 'APPROVED' || p.kind === 'REFUND') continue;
    if (
      !best ||
      p.amount > best.amount ||
      (p.amount === best.amount && p.createdAt < best.createdAt)
    ) {
      best = p;
    }
  }
  return best?.method ?? null;
}
