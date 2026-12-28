import type {
  GuestDocumentKind,
  PaymentKind,
  PaymentMethod,
  PaymentStatus,
  SensitiveConsentBy,
} from '@/generated/prisma/enums';
import type { LocalDate } from '@/lib/dates';
// O módulo da lista, não `payments.ts`: este arquivo vai para o cliente, e `payments.ts`
// importa o banco. `payments.ts` reexporta a mesma constante.
import { canRefundViaMp, DESK_PAYMENT_METHODS } from '@/modules/reservations/payment-methods';

import { weekdayShort } from '../../mapa/labels';

export const PAYMENT_METHODS: Record<PaymentMethod, string> = {
  CASH: 'Dinheiro',
  CARD_DESK: 'Cartão na maquininha',
  PIX_MANUAL: 'Pix conferido no balcão',
  TRANSFER: 'Transferência',
  PIX_MP: 'Pix pelo Mercado Pago',
};

/** Formas que o balcão lança à mão (o Pix do Mercado Pago chega pelo provedor). */
export const DESK_METHODS = DESK_PAYMENT_METHODS;

export function refundMethodOptions(
  amount = 0,
  mpRefundable = 0,
): Array<{ value: PaymentMethod; label: string }> {
  const methods: readonly PaymentMethod[] = canRefundViaMp(amount, mpRefundable)
    ? ['PIX_MP', ...DESK_METHODS]
    : DESK_METHODS;
  return methods.map((m) => ({ value: m, label: PAYMENT_METHODS[m] }));
}

export interface RefundMethodChoice {
  defaultMethod: PaymentMethod;
  options: ReturnType<typeof refundMethodOptions>;
}

export const PAYMENT_KINDS: Record<PaymentKind, string> = {
  DEPOSIT: 'Sinal',
  BALANCE: 'Saldo',
  EXTRA: 'Extra (consumo, taxa)',
  REFUND: 'Estorno',
};

export const DESK_KINDS = ['BALANCE', 'DEPOSIT', 'EXTRA'] as const;

export const PAYMENT_STATUS: Record<PaymentStatus, string> = {
  APPROVED: 'Aprovado',
  PENDING: 'Pendente',
  REJECTED: 'Recusado',
  EXPIRED: 'Expirado',
  REFUNDED: 'Estornado',
};

/** Tipo da foto de documento (ficha, painel e versão para imprimir dos dados). */
export const DOCUMENT_KINDS: Record<GuestDocumentKind, string> = {
  FRONT: 'Frente do documento',
  BACK: 'Verso do documento',
  PASSPORT: 'Passaporte',
  OTHER: 'Outro documento',
};

/** Quem autorizou guardar raça e deficiência ("autorizado ..."). */
export const SENSITIVE_CONSENTED_BY: Record<SensitiveConsentBy, string> = {
  SELF: 'pelo próprio hóspede',
  GUARDIAN: 'pelo responsável',
  DESK: 'na recepção, a pedido do hóspede',
};

/** "qui, 10/06/2031". */
export function fullDate(d: LocalDate): string {
  return `${weekdayShort(d)}, ${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}`;
}

/** "2 adultos, 1 criança". */
export function guestsLabel(adults: number, children: number): string {
  const a = adults === 1 ? '1 adulto' : `${adults} adultos`;
  if (children === 0) return a;
  return `${a}, ${children === 1 ? '1 criança' : `${children} crianças`}`;
}

/** Data e hora de um instante no fuso do hotel: "10/06/2031 14:05". */
export function dateTimeIn(instant: Date, timezone: string): string {
  return new Intl.DateTimeFormat('pt-BR', {
    timeZone: timezone,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
    .format(instant)
    .replace(',', '');
}

/** Como o reembolso pedido foi calculado: "Cancelado pelo hotel (100%)", "Pela política (50%)". */
export function refundBasisLabel(r: { byHotel: boolean; pct: number | null }): string {
  if (r.byHotel) return 'Cancelado pelo hotel (100%)';
  return r.pct === null ? 'Pela política' : `Pela política (${r.pct}%)`;
}
