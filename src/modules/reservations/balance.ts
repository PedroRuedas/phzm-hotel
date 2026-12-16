/**
 * Regra única de saldo da reserva (centavos): `saldo = total + extras − pago`.
 *
 * - `total`: diárias gravadas na reserva.
 * - `extras`: consumos lançados na conta (`folio_item`) que não foram estornados.
 * - `pago`: Σ pagamentos `APPROVED`; estorno (`REFUND`) entra negativo.
 *
 * Saldo negativo é crédito do hóspede. Ficha, mapa, lista e `recordDeskPayment` passam todos
 * por aqui; as funções puras (`toBalance`, `extrasOf`, `paidOf`) são a mesma regra sem banco.
 */
import type { PaymentKind, PaymentStatus } from '@/generated/prisma/enums';
import { NotFoundError } from '@/server/auth/errors';
import type { TenantTx } from '@/server/db/tenant';

export interface Balance {
  total: number;
  extras: number;
  paid: number;
  balance: number;
}

export function toBalance(total: number, extras: number, paid: number): Balance {
  return { total, extras, paid, balance: total + extras - paid };
}

/** Σ dos consumos não estornados. */
export function extrasOf(items: ReadonlyArray<{ amount: number; voidedAt: Date | null }>): number {
  return items.reduce((sum, item) => (item.voidedAt === null ? sum + item.amount : sum), 0);
}

/** Σ pagamentos `APPROVED`, com `REFUND` subtraindo. */
export function paidOf(
  payments: ReadonlyArray<{ kind: PaymentKind; status: PaymentStatus; amount: number }>,
): number {
  return payments.reduce(
    (sum, p) =>
      p.status === 'APPROVED' ? sum + (p.kind === 'REFUND' ? -p.amount : p.amount) : sum,
    0,
  );
}

export function balanceOf(input: {
  total: number;
  items: ReadonlyArray<{ amount: number; voidedAt: Date | null }>;
  payments: ReadonlyArray<{ kind: PaymentKind; status: PaymentStatus; amount: number }>;
}): Balance {
  return toBalance(input.total, extrasOf(input.items), paidOf(input.payments));
}

/**
 * Σ pagamentos `APPROVED` de várias reservas, numa única consulta (sem N+1): soma no banco,
 * um grupo por reserva e tipo; `REFUND` subtrai. Reserva sem pagamento não aparece no mapa
 * (quem chama usa `?? 0`). Única fonte da regra de "pago".
 */
export async function paidByReservation(
  tx: TenantTx,
  tenantId: string,
  reservationIds: readonly string[],
): Promise<Map<string, number>> {
  const paid = new Map<string, number>();
  if (reservationIds.length === 0) return paid;
  const sums = await tx.payment.groupBy({
    by: ['reservationId', 'kind'],
    where: { tenantId, reservationId: { in: [...reservationIds] }, status: 'APPROVED' },
    _sum: { amount: true },
  });
  for (const g of sums) {
    const signed = paidOf([{ kind: g.kind, status: 'APPROVED', amount: g._sum.amount ?? 0 }]);
    paid.set(g.reservationId, (paid.get(g.reservationId) ?? 0) + signed);
  }
  return paid;
}

/** Σ consumos não estornados de várias reservas, numa única consulta. */
export async function extrasByReservation(
  tx: TenantTx,
  tenantId: string,
  reservationIds: readonly string[],
): Promise<Map<string, number>> {
  const extras = new Map<string, number>();
  if (reservationIds.length === 0) return extras;
  const sums = await tx.folioItem.groupBy({
    by: ['reservationId'],
    where: { tenantId, reservationId: { in: [...reservationIds] }, voidedAt: null },
    _sum: { amount: true },
  });
  for (const g of sums) extras.set(g.reservationId, g._sum.amount ?? 0);
  return extras;
}

/** Saldo de várias reservas de uma vez (duas consultas, qualquer que seja o número). */
export async function reservationBalances(
  tx: TenantTx,
  tenantId: string,
  reservations: ReadonlyArray<{ id: string; total: number }>,
): Promise<Map<string, Balance>> {
  const ids = reservations.map((r) => r.id);
  // Em sequência: a transação usa uma conexão só.
  const paid = await paidByReservation(tx, tenantId, ids);
  const extras = await extrasByReservation(tx, tenantId, ids);
  return new Map(
    reservations.map((r) => [r.id, toBalance(r.total, extras.get(r.id) ?? 0, paid.get(r.id) ?? 0)]),
  );
}

/** Saldo de uma reserva. De outro hotel ou inexistente → `NotFoundError`. */
export async function reservationBalance(
  tx: TenantTx,
  tenantId: string,
  reservationId: string,
): Promise<Balance> {
  const reservation = await tx.reservation.findFirst({
    where: { id: reservationId, tenantId },
    select: { id: true, total: true },
  });
  if (!reservation) throw new NotFoundError();
  return (await reservationBalances(tx, tenantId, [reservation])).get(reservationId)!;
}

/**
 * Pendência de saída acompanha o saldo. Chamada na mesma transação, depois de toda mudança de
 * saldo (pagamento, Pix do MP, sinal, consumo, estorno). Sem pendência (`pendingBalance`
 * nulo), nada muda. Com saldo ainda a receber, a pendência passa a ser o que falta (o motivo
 * fica); saldo zerado ou crédito encerra a pendência (valor e motivo nulos).
 */
export async function syncPendingBalance(
  tx: TenantTx,
  tenantId: string,
  reservationId: string,
): Promise<void> {
  const reservation = await tx.reservation.findFirst({
    where: { id: reservationId, tenantId },
    select: { pendingBalance: true },
  });
  if (reservation?.pendingBalance == null) return;
  const { balance } = await reservationBalance(tx, tenantId, reservationId);
  if (balance === reservation.pendingBalance) return;
  await tx.reservation.updateMany({
    where: { id: reservationId, tenantId },
    data: balance > 0 ? { pendingBalance: balance } : { pendingBalance: null, pendingReason: null },
  });
}
