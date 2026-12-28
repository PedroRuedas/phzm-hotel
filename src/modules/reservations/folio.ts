/**
 * Ficha da reserva (por código, dentro do hotel) e a lista de reservas da recepção. Só
 * leitura, exige `frontdesk.operate` (quem vê o mapa). A ficha mostra telefone e e-mail do
 * hóspede: a recepção precisa deles. Saldo sai de `reservationBalance(s)` (`balance.ts`), a
 * regra única: total + consumos − pago.
 */
import { z } from 'zod';

import type { Prisma } from '@/generated/prisma/client';

import type {
  PaymentKind,
  PaymentMethod,
  PaymentStatus,
  RefundRequestStatus,
  ReservationChannel,
  ReservationStatus,
} from '@/generated/prisma/enums';
import { fromDbDate, todayIn, toDbDate, type LocalDate } from '@/lib/dates';
import { buildPaymentLink, type PaymentLink } from '@/modules/payments/payment-link';
import { CancellationPolicy } from '@/modules/rates/policy';
import { NotFoundError } from '@/server/auth/errors';
import { can } from '@/server/auth/permissions';
import { requireMembership } from '@/server/auth/session';
import { withTenant } from '@/server/db/tenant';

import { reservationBalance, reservationBalances, type Balance } from './balance';
import { CHARGEABLE, recentChargeDescriptions } from './charges';
import {
  checkInBlocker,
  checkOutBlocker,
  isEarlyCheckOut,
  lifecycleFacts,
  noShowBlocker,
  unusedNightsAmount,
} from './lifecycle';
import { PAYABLE } from './payments';
import { nightsOf, type BreakdownNight } from './price-breakdown';
import { mpRefundableByPayment, refundableCeiling } from './refunds';
import { CHANGEABLE } from './shared';
import { arrivalsWhere, departuresWhere } from './today';

/** Código como o `generateReservationCode` sorteia (6 caracteres), já em maiúsculas. */
const CODE = /^[A-Z0-9]{6}$/;

/** Noite do snapshot da estadia (centavos, já com extras e desconto). */
export type FolioNight = BreakdownNight;

export interface FolioStay {
  id: string;
  roomName: string;
  roomTypeName: string;
  ratePlanName: string;
  checkIn: LocalDate;
  checkOut: LocalDate;
  adults: number;
  children: number;
  /** Do `priceBreakdown` gravado; vazio se o snapshot não puder ser lido. */
  nights: FolioNight[];
  total: number;
}

export interface FolioPayment {
  id: string;
  kind: PaymentKind;
  method: PaymentMethod;
  status: PaymentStatus;
  amount: number;
  createdAt: Date;
  approvedAt: Date | null;
  lastError: string | null;
  orphanRefundable: number;
  canRefundOrphan: boolean;
  canResolveRefund: boolean;
  canRetryRefund: boolean;
}

/** Consumo lançado na conta. Estornado continua na lista, fora do saldo. */
export interface FolioCharge {
  id: string;
  stayId: string | null;
  description: string;
  quantity: number;
  /** Centavos. */
  unitPrice: number;
  amount: number;
  createdAt: Date;
  voided: boolean;
  voidReason: string | null;
}

export interface FolioRefundRequest {
  id: string;
  amount: number;
  status: RefundRequestStatus;
  reason: string;
  /** "Cancelado pelo hotel" (100%). */
  byHotel: boolean;
  /** Percentual usado; `null` em pedidos anteriores a esta coluna. */
  pct: number | null;
  createdAt: Date;
  decidedAt: Date | null;
  /** Motivo de quem decidiu (a recusa sempre tem). */
  decisionReason: string | null;
}

export interface ReservationFolio {
  id: string;
  code: string;
  status: ReservationStatus;
  channel: ReservationChannel;
  createdAt: Date;
  cancelledAt: Date | null;
  notes: string | null;
  /** Fuso do hotel, para mostrar os instantes (pagamentos) na hora local. */
  timezone: string;
  guest: { name: string; phone: string | null; email: string | null };
  /** `null` se o snapshot gravado não seguir o schema atual. */
  policy: CancellationPolicy | null;
  stays: FolioStay[];
  payments: FolioPayment[];
  mpRefundable: number;
  /** Pedidos de reembolso da Recepção, o mais antigo primeiro. */
  refundRequests: FolioRefundRequest[];
  /** Consumos da conta, o mais antigo primeiro (estornados inclusive). */
  items: FolioCharge[];
  /** Atalhos de descrição: as últimas 10 lançadas no hotel. */
  chargeSuggestions: string[];
  /** O status aceita lançar consumo (o serviço confere de novo). */
  canCharge: boolean;
  balance: Balance;
  /** Saldo deixado como pendência no check-out (centavos); `null` sem pendência. */
  pending: { amount: number; reason: string | null } | null;
  /** O status aceita pagamento (o serviço confere de novo). */
  canPay: boolean;
  /** O status aceita cancelamento. */
  canCancel: boolean;
  /** Sinal combinado (centavos). */
  depositAmount: number;
  /** Até quando a reserva `PENDING` segura o quarto; `null` fora disso. */
  holdExpiresAt: Date | null;
  /** `PENDING` ou `EXPIRED`: a recepção pode confirmar o sinal (o serviço confere de novo). */
  canConfirmDeposit: boolean;
  canCreatePaymentLink: boolean;
  publicToken: string | null;
  paymentLink: PaymentLink | null;
  /** Check-in, check-out e no-show válidos agora, pelas regras do serviço (que confere de novo). */
  lifecycle: FolioLifecycle;
}

export interface FolioLifecycle {
  canCheckIn: boolean;
  canCheckOut: boolean;
  canMarkNoShow: boolean;
  /** O check-out de hoje encurta a estadia (a saída marcada ainda não chegou). */
  earlyCheckOut: boolean;
  /** Na saída antecipada: quanto as noites não usadas somam (sai do total se não cobrar). */
  unusedNights: number;
  /** Quem pode liberar a saída com saldo a receber como pendência (`refunds.approve`). */
  canReleasePending: boolean;
  /** "Hoje" no fuso do hotel. */
  today: LocalDate;
  /** Reserva confirmada que ainda não aceita check-in: o motivo (ex.: "a partir de 15/03"). */
  checkInHint: string | null;
}

export interface FolioOptions {
  /** Relógio injetável: decide quais ações do dia (check-in, no-show) aparecem. */
  now?: () => Date;
}

/**
 * Se a reserva `code` existe neste hotel (sem diferença de maiúsculas). Consulta leve para o
 * `layout.tsx` da ficha decidir o 404 acima do `loading.tsx`: depois que o skeleton começou
 * a resposta, um `notFound()` na página sairia como HTTP 200.
 */
export async function reservationExists(
  headers: Headers,
  tenantSlug: string,
  rawCode: string,
): Promise<boolean> {
  // Leitura: o painel suspenso fica só para consulta (D4).
  const { tenantId } = await requireMembership(headers, tenantSlug, 'frontdesk.operate', {
    allowWhenSuspended: true,
  });
  const code = rawCode.trim().toUpperCase();
  if (!CODE.test(code)) return false;
  const found = await withTenant(tenantId, (tx) =>
    tx.reservation.findFirst({ where: { tenantId, code }, select: { id: true } }),
  );
  return found !== null;
}

/**
 * Ficha completa da reserva `code` (sem diferença de maiúsculas). Código malformado,
 * inexistente ou de outro hotel → `NotFoundError` (a página vira 404).
 */
export async function getReservationFolio(
  headers: Headers,
  tenantSlug: string,
  rawCode: string,
  options: FolioOptions = {},
): Promise<ReservationFolio> {
  // Leitura: o painel suspenso fica só para consulta (D4).
  const { tenantId, role } = await requireMembership(headers, tenantSlug, 'frontdesk.operate', {
    allowWhenSuspended: true,
  });
  const code = rawCode.trim().toUpperCase();
  if (!CODE.test(code)) throw new NotFoundError();
  return withTenant(tenantId, async (tx) => {
    const r = await tx.reservation.findFirst({
      where: { tenantId, code },
      select: {
        id: true,
        code: true,
        status: true,
        channel: true,
        createdAt: true,
        cancelledAt: true,
        notes: true,
        policySnapshot: true,
        depositAmount: true,
        publicToken: true,
        holdExpiresAt: true,
        pendingBalance: true,
        pendingReason: true,
        guest: { select: { name: true, phone: true, email: true } },
        stays: {
          orderBy: [{ checkIn: 'asc' }, { id: 'asc' }],
          select: {
            id: true,
            checkIn: true,
            checkOut: true,
            adults: true,
            children: true,
            priceBreakdown: true,
            total: true,
            room: { select: { name: true, roomType: { select: { name: true } } } },
            ratePlan: { select: { name: true } },
          },
        },
        payments: {
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: {
            id: true,
            kind: true,
            method: true,
            status: true,
            amount: true,
            createdAt: true,
            approvedAt: true,
            lastError: true,
            orphan: true,
            refundOfPaymentId: true,
            retryOfRefundId: true,
          },
        },
        folioItems: {
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: {
            id: true,
            stayId: true,
            description: true,
            quantity: true,
            unitPrice: true,
            amount: true,
            createdAt: true,
            voidedAt: true,
            voidReason: true,
          },
        },
        refundRequests: {
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: {
            id: true,
            amount: true,
            status: true,
            reason: true,
            byHotel: true,
            pct: true,
            createdAt: true,
            decidedAt: true,
            decisionReason: true,
          },
        },
      },
    });
    if (!r) throw new NotFoundError();
    const tenant = await tx.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { timezone: true, name: true },
    });
    const canCreatePaymentLink = r.status === 'PENDING' && can(role, 'reservations.write');
    const publicToken = canCreatePaymentLink ? r.publicToken || null : null;
    const policy = CancellationPolicy.safeParse(r.policySnapshot);
    const balance = await reservationBalance(tx, tenantId, r.id);
    const stayDates = r.stays.map((s) => ({
      checkIn: fromDbDate(s.checkIn),
      checkOut: fromDbDate(s.checkOut),
      total: s.total,
      priceBreakdown: s.priceBreakdown,
    }));
    const facts = await lifecycleFacts(tx, {
      tenantId,
      status: r.status,
      stays: stayDates,
      now: (options.now ?? (() => new Date()))(),
      balance: balance.balance,
    });
    // O botão aparece com saldo a receber: o formulário mostra quanto falta e, para o gerente,
    // a pendência. O serviço confere o saldo de novo.
    const canCheckOut = checkOutBlocker(facts, { pending: true }) === null;
    const earlyCheckOut = canCheckOut && isEarlyCheckOut(facts);
    const checkInRefusal = checkInBlocker(facts);
    const sources = await mpRefundableByPayment(tx, tenantId, r.id);
    const amounts = new Map(sources.map((source) => [source.paymentId, source.refundable]));
    const replaced = new Set(r.payments.map((payment) => payment.retryOfRefundId));
    const failures = r.payments.filter(
      (payment) =>
        payment.kind === 'REFUND' && payment.status === 'REJECTED' && !replaced.has(payment.id),
    );
    const failedIds = new Set(failures.map((p) => p.id));
    const failedSources = new Set(
      failures.filter((p) => p.method === 'PIX_MP').map((p) => p.refundOfPaymentId),
    );
    const ceiling = r.payments.some((payment) => payment.orphan)
      ? await refundableCeiling(tx, tenantId, r.id)
      : 0;
    return {
      id: r.id,
      code: r.code,
      status: r.status,
      channel: r.channel,
      createdAt: r.createdAt,
      cancelledAt: r.cancelledAt,
      notes: r.notes,
      timezone: tenant.timezone,
      guest: r.guest,
      policy: policy.success ? policy.data : null,
      stays: r.stays.map((s) => ({
        id: s.id,
        roomName: s.room.name,
        roomTypeName: s.room.roomType.name,
        ratePlanName: s.ratePlan.name,
        checkIn: fromDbDate(s.checkIn),
        checkOut: fromDbDate(s.checkOut),
        adults: s.adults,
        children: s.children,
        nights: nightsOf(s.priceBreakdown),
        total: s.total,
      })),
      payments: r.payments.map((payment) => {
        const orphanRefundable = payment.orphan
          ? Math.min(amounts.get(payment.id) ?? 0, ceiling)
          : 0;
        const canResolveRefund = failedIds.has(payment.id);
        return {
          id: payment.id,
          kind: payment.kind,
          method: payment.method,
          status: payment.status,
          amount: payment.amount,
          createdAt: payment.createdAt,
          approvedAt: payment.approvedAt,
          lastError: payment.lastError,
          orphanRefundable,
          canRefundOrphan: orphanRefundable > 0 && !failedSources.has(payment.id),
          canResolveRefund,
          canRetryRefund:
            canResolveRefund && payment.method === 'PIX_MP' && payment.refundOfPaymentId !== null,
        };
      }),
      mpRefundable: sources.reduce((total, source) => total + source.refundable, 0),
      refundRequests: r.refundRequests,
      items: r.folioItems.map(({ voidedAt, ...item }) => ({ ...item, voided: voidedAt !== null })),
      chargeSuggestions: CHARGEABLE.includes(r.status)
        ? await recentChargeDescriptions(tx, tenantId)
        : [],
      canCharge: CHARGEABLE.includes(r.status),
      balance,
      pending:
        r.pendingBalance === null ? null : { amount: r.pendingBalance, reason: r.pendingReason },
      canPay: PAYABLE.includes(r.status),
      canCancel: CHANGEABLE.includes(r.status),
      depositAmount: r.depositAmount,
      holdExpiresAt: r.holdExpiresAt,
      canConfirmDeposit: r.status === 'PENDING' || r.status === 'EXPIRED',
      canCreatePaymentLink,
      publicToken,
      paymentLink: publicToken
        ? buildPaymentLink(tenantSlug, publicToken, {
            code: r.code,
            hotelName: tenant.name,
            phone: r.guest.phone,
          })
        : null,
      lifecycle: {
        canCheckIn: checkInRefusal === null,
        canCheckOut,
        canMarkNoShow: noShowBlocker(facts) === null,
        earlyCheckOut,
        unusedNights: earlyCheckOut ? unusedNightsAmount(stayDates, facts.today) : 0,
        canReleasePending: can(role, 'refunds.approve'),
        today: facts.today,
        checkInHint: r.status === 'CONFIRMED' ? (checkInRefusal?.message ?? null) : null,
      },
    };
  });
}

const searchInput = z.object({
  q: z.string().trim().max(120).optional(),
  /** Só as reservas `PENDING` (aguardando o sinal). */
  awaitingDeposit: z.boolean().default(false),
  /** Só as que saíram com saldo liberado como pendência e ainda não pago. */
  pending: z.boolean().default(false),
  movement: z.enum(['chegando', 'hospedadas', 'saindo']).optional(),
  page: z.number().int().min(1).max(10_000).default(1),
  pageSize: z.number().int().min(1).max(100).default(20),
});

export interface ReservationListItem {
  code: string;
  guestName: string;
  status: ReservationStatus;
  channel: ReservationChannel;
  /** Primeira entrada e última saída das estadias. */
  checkIn: LocalDate | null;
  checkOut: LocalDate | null;
  total: number;
  balance: number;
}

export interface ReservationList {
  items: ReservationListItem[];
  page: number;
  hasNext: boolean;
}

/**
 * Reservas do hotel, as criadas por último primeiro, paginadas no banco. `q` busca no
 * código (sem diferença de maiúsculas) ou no nome do hóspede (trecho, sem diferença de
 * maiúsculas); `awaitingDeposit` deixa só as que aguardam o sinal e `pending`, só as que
 * saíram com pendência ainda aberta.
 */
export async function searchReservations(
  headers: Headers,
  tenantSlug: string,
  rawInput: z.input<typeof searchInput>,
  options: FolioOptions = {},
): Promise<ReservationList> {
  // Leitura: o painel suspenso fica só para consulta (D4).
  const { tenantId } = await requireMembership(headers, tenantSlug, 'frontdesk.operate', {
    allowWhenSuspended: true,
  });
  const { q, awaitingDeposit, pending, movement, page, pageSize } = searchInput.parse(rawInput);
  return withTenant(tenantId, async (tx) => {
    const operational: Prisma.ReservationWhereInput = {};
    if (movement === 'hospedadas') {
      operational.status = 'CHECKED_IN';
    } else if (movement) {
      const { timezone } = await tx.tenant.findUniqueOrThrow({
        where: { id: tenantId },
        select: { timezone: true },
      });
      const day = toDbDate(todayIn(timezone, options.now?.() ?? new Date()));
      operational.stays = {
        some:
          movement === 'chegando' ? arrivalsWhere(tenantId, day) : departuresWhere(tenantId, day),
      };
    }
    const rows = await tx.reservation.findMany({
      where: {
        tenantId,
        AND: [operational],
        ...(awaitingDeposit ? { status: 'PENDING' as const } : {}),
        ...(pending ? { pendingBalance: { not: null } } : {}),
        ...(q
          ? {
              OR: [
                { code: { contains: q.toUpperCase() } },
                { guest: { name: { contains: q, mode: 'insensitive' } } },
              ],
            }
          : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: (page - 1) * pageSize,
      // Um a mais diz se há próxima página sem um `count` à parte.
      take: pageSize + 1,
      select: {
        id: true,
        code: true,
        status: true,
        channel: true,
        total: true,
        guest: { select: { name: true } },
        stays: { select: { checkIn: true, checkOut: true } },
      },
    });
    const shown = rows.slice(0, pageSize);
    const balances = await reservationBalances(tx, tenantId, shown);
    return {
      page,
      hasNext: rows.length > pageSize,
      items: shown.map((r) => {
        const ins = r.stays.map((s) => fromDbDate(s.checkIn)).sort();
        const outs = r.stays.map((s) => fromDbDate(s.checkOut)).sort();
        return {
          code: r.code,
          guestName: r.guest.name,
          status: r.status,
          channel: r.channel,
          checkIn: ins[0] ?? null,
          checkOut: outs.at(-1) ?? null,
          total: r.total,
          balance: balances.get(r.id)?.balance ?? r.total,
        };
      }),
    };
  });
}
