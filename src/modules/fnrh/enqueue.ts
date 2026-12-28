/**
 * A regra única que decide quais envios à FNRH devem existir para uma reserva (spec Fase 5B
 * §5.3.3). `planFnrh` é puro (as seis regras); `reconcileFnrh` lê o estado atual da reserva,
 * aplica o plano por upsert na chave de idempotência e nunca chama o governo: quem envia é o
 * job `fnrh.submit`.
 *
 * Chamada na mesma transação, depois do `recordAudit`, por: check-in e check-out, gravar a
 * ficha (`writeFicha`: balcão, pré-check-in, gov.br), adicionar ou remover acompanhante, salvar
 * ou remover dados sensíveis, conectar e reconectar, "Enviar ao governo" (`manual`) e o job
 * depois de um `REGISTER` `SENT`. Idempotente: chamar duas vezes dá no mesmo.
 */
import type {
  FnrhOperation,
  FnrhSubmissionStatus,
  ReservationStatus,
} from '@/generated/prisma/enums';
import { fromDbDate, type LocalDate } from '@/lib/dates';
import {
  fnrhReady,
  type FichaGuest,
  type FichaReservation,
  type GuardianDocuments,
} from '@/modules/guests/ficha-rules';
import { loadFnrhDomains, type FnrhDomains } from '@/modules/guests/fnrh-domains';
import { reservationGuests, type ReservationGuestRow } from '@/modules/guests/reservation-guests';
import type { TenantTx } from '@/server/db/tenant';

export type ReconcileConnection = 'NONE' | 'CONNECTED' | 'NEEDS_RECONNECT';

export interface ReconcileRow {
  key: string;
  operation: FnrhOperation;
  guestId: string | null;
  status: FnrhSubmissionStatus;
}

export interface ReconcileGuest {
  guestId: string;
  /** A recepção marcou "Não enviar este hóspede ao governo". */
  excluded: boolean;
  /** `fnrhReady`: a ficha pode ir ao governo. */
  ready: boolean;
  hospedeId: string | null;
  checkedOutAt: Date | null;
}

export interface ReconcileState {
  connection: ReconcileConnection;
  autoSubmit: boolean;
  manual: boolean;
  reservationStatus: ReservationStatus;
  rows: ReconcileRow[];
  guests: ReconcileGuest[];
}

export type FnrhBlockCode = 'FICHA_INCOMPLETA' | 'SEM_CONEXAO' | 'CONEXAO_RECUSADA';

export interface ReconcileUpsert {
  operation: FnrhOperation;
  guestId: string | null;
  status: 'PENDING' | 'BLOCKED';
  lastError: 'FICHA_INCOMPLETA' | null;
  /** Reativação manual de uma linha `FAILED`/`CANCELLED`: tentativas voltam a zero. */
  resetAttempts: boolean;
}

export interface ReconcilePlan {
  upserts: ReconcileUpsert[];
  /** As linhas `PENDING` da reserva param com este motivo. */
  blockPending: 'SEM_CONEXAO' | 'CONEXAO_RECUSADA' | null;
  /** O `REGISTER` foi cancelado: o que não foi enviado vai junto. */
  cancelUnsent: boolean;
}

export const FICHA_INCOMPLETA = 'FICHA_INCOMPLETA';

/** `<reservationId>:<operation>:<guestId|->`, a chave única de cada envio no hotel. */
export function fnrhIdempotencyKey(
  reservationId: string,
  operation: FnrhOperation,
  guestId: string | null,
): string {
  return `${reservationId}:${operation}:${guestId ?? '-'}`;
}

const LIVE_STATUSES: ReadonlySet<ReservationStatus> = new Set(['CHECKED_IN', 'CHECKED_OUT']);

/**
 * A linha que deve existir para `operation`/`guestId`, ou null se a existente fica como está:
 * `SENT` e `PROCESSING` nunca são tocadas; `FAILED` e `CANCELLED` só voltam com `manual`.
 */
function desired(
  existing: ReconcileRow | undefined,
  manual: boolean,
  operation: FnrhOperation,
  guestId: string | null,
  ready: boolean,
): ReconcileUpsert | null {
  const status = existing?.status;
  if (status === 'SENT' || status === 'PROCESSING') return null;
  const dormant = status === 'FAILED' || status === 'CANCELLED';
  if (dormant && !manual) return null;
  return {
    operation,
    guestId,
    status: ready ? 'PENDING' : 'BLOCKED',
    lastError: ready ? null : FICHA_INCOMPLETA,
    resetAttempts: dormant,
  };
}

/** As seis regras de §5.3.3, sobre o estado atual da reserva. Puro. */
export function planFnrh(state: ReconcileState): ReconcilePlan {
  const plan: ReconcilePlan = { upserts: [], blockPending: null, cancelUnsent: false };
  const { manual, rows } = state;

  // 1. Sem conexão (ou recusada): o que está na fila para; nada é criado.
  if (state.connection !== 'CONNECTED') {
    if (rows.some((r) => r.status === 'PENDING')) {
      plan.blockPending = state.connection === 'NONE' ? 'SEM_CONEXAO' : 'CONEXAO_RECUSADA';
    }
    return plan;
  }
  // 2. Envio automático desligado: só o que alguém já pediu (linhas) ou o pedido manual.
  if (!state.autoSubmit && !manual && rows.length === 0) return plan;
  // 3. A reserva só existe para o governo depois do check-in.
  if (!LIVE_STATUSES.has(state.reservationStatus)) return plan;

  const register = rows.find((r) => r.operation === 'REGISTER');
  // 6. "Não enviar" no registro: o resto que não foi enviado vai junto.
  if (register?.status === 'CANCELLED' && !manual) {
    plan.cancelUnsent = true;
    return plan;
  }

  const toSend = state.guests.filter((g) => !g.excluded);
  const find = (operation: FnrhOperation, guestId: string | null) =>
    rows.find((r) => r.operation === operation && r.guestId === guestId);

  // 4. Sem registro enviado: o REGISTER manda a reserva toda (com check-out, se já saiu).
  if (register?.status !== 'SENT') {
    const allReady = toSend.every((g) => g.ready);
    const upsert = desired(register, manual, 'REGISTER', null, allReady);
    if (upsert) plan.upserts.push(upsert);
    return plan;
  }

  // 5. Registro enviado: inclui quem ainda não está no governo e informa as saídas.
  for (const g of toSend) {
    if (g.hospedeId) continue;
    const upsert = desired(find('ADD_GUEST', g.guestId), manual, 'ADD_GUEST', g.guestId, g.ready);
    if (upsert) plan.upserts.push(upsert);
  }
  if (state.reservationStatus === 'CHECKED_OUT') {
    for (const g of state.guests) {
      if (!g.hospedeId || g.checkedOutAt) continue;
      const upsert = desired(find('CHECKOUT', g.guestId), manual, 'CHECKOUT', g.guestId, true);
      if (upsert) plan.upserts.push(upsert);
    }
  }
  return plan;
}

/** Primeiro nome, para os avisos ("falta a ficha de Ana"). */
function firstName(name: string): string {
  return name.trim().split(/\s+/)[0] ?? '';
}

/**
 * O motivo de o envio estar parado, para a tela: o primeiro hóspede a enviar sem ficha pronta.
 * Todos prontos (ou excluídos): null.
 */
export function fnrhBlockReason(
  guests: readonly { name: string; excluded: boolean; ready: boolean }[],
): string | null {
  const missing = guests.find((g) => !g.excluded && !g.ready);
  if (!missing) return null;
  const name = firstName(missing.name);
  return name ? `Parada: falta a ficha de ${name}` : 'Parada: ficha incompleta';
}

/** O que `fnrhReady` lê de cada hóspede (a linha do banco serve como está). */
export const FNRH_READY_GUEST_SELECT = {
  id: true,
  name: true,
  phone: true,
  email: true,
  nationalityCountry: true,
  residenceCountry: true,
  gender: true,
  birthDate: true,
  cpfEnc: true,
  documentType: true,
  documentNumberEnc: true,
  zipCode: true,
  street: true,
  number: true,
  district: true,
  cityCode: true,
  guardianDocumentEnc: true,
} as const;

/**
 * `fnrhReady` de cada hóspede da reserva. O responsável do menor (`guardianGuestId`) é outro
 * hóspede da mesma reserva: os documentos dele vêm de `guestsById`. Puro.
 */
export function readinessOf(
  rows: readonly ReservationGuestRow[],
  guestsById: ReadonlyMap<string, FichaGuest & GuardianDocuments>,
  reservation: FichaReservation,
  domains: FnrhDomains,
  checkIn: LocalDate,
): Map<string, boolean> {
  const out = new Map<string, boolean>();
  for (const row of rows) {
    const guest = guestsById.get(row.guestId);
    if (!guest) {
      out.set(row.guestId, false);
      continue;
    }
    const guardian = row.guardianGuestId ? (guestsById.get(row.guardianGuestId) ?? null) : null;
    const { ready } = fnrhReady(
      { ...guest, guardianGuestId: row.guardianGuestId },
      reservation,
      domains,
      checkIn,
      guardian,
    );
    out.set(row.guestId, ready);
  }
  return out;
}

/** O que `loadReadiness` lê da reserva (a primeira estadia decide quem é menor). */
export interface ReadinessReservation extends FichaReservation {
  createdAt: Date;
  /** Ordenadas pela entrada; basta a primeira. */
  stays: { checkIn: Date }[];
}

/**
 * `fnrhReady` de cada hóspede da reserva lido do banco, com o nome (para os avisos "falta a
 * ficha de Ana"). Usado pelo `reconcileFnrh` e pelo cartão FNRH da ficha.
 */
export async function loadReadiness(
  tx: TenantTx,
  tenantId: string,
  rows: readonly ReservationGuestRow[],
  reservation: ReadinessReservation,
): Promise<{ ready: Map<string, boolean>; names: Map<string, string> }> {
  const found = await tx.guest.findMany({
    where: { tenantId, id: { in: rows.map((r) => r.guestId) } },
    select: FNRH_READY_GUEST_SELECT,
  });
  const first = reservation.stays[0];
  // Reserva sempre tem estadia; sem ela, a data de criação decide quem é menor (como a ficha).
  const checkIn = first ? fromDbDate(first.checkIn) : fromDbDate(reservation.createdAt);
  const ready = readinessOf(
    rows,
    new Map(found.map((g) => [g.id, g])),
    reservation,
    await loadFnrhDomains(tx),
    checkIn,
  );
  return { ready, names: new Map(found.map((g) => [g.id, g.name])) };
}

export interface ReconcileOptions {
  /** "Enviar ao governo" no cartão: cria mesmo sem envio automático e reativa FAILED/CANCELLED. */
  manual?: boolean;
  /** Relógio injetável (próxima tentativa das linhas reativadas). */
  now?: Date;
}

/**
 * Recalcula as linhas FNRH da reserva pelo estado atual e grava a diferença. Roda na transação
 * de quem chama (que já travou a reserva, quando é o caso). Nunca chama o governo.
 */
export async function reconcileFnrh(
  tx: TenantTx,
  tenantId: string,
  reservationId: string,
  opts: ReconcileOptions = {},
): Promise<void> {
  const manual = opts.manual ?? false;
  const reservation = await tx.reservation.findFirst({
    where: { tenantId, id: reservationId },
    select: {
      status: true,
      createdAt: true,
      travelReason: true,
      transportMode: true,
      stays: { orderBy: { checkIn: 'asc' }, take: 1, select: { checkIn: true } },
    },
  });
  if (!reservation) return;
  const connection = await tx.fnrhConnection.findFirst({
    where: { tenantId },
    select: { status: true, autoSubmit: true },
  });
  const existing = await tx.fnrhSubmission.findMany({
    where: { tenantId, reservationId },
    select: {
      idempotencyKey: true,
      operation: true,
      guestId: true,
      status: true,
      lastError: true,
    },
  });

  const live = connection?.status === 'CONNECTED' && LIVE_STATUSES.has(reservation.status);
  let guests: ReconcileGuest[] = [];
  if (live) {
    const rows = await reservationGuests(tx, tenantId, reservationId);
    // Principal sem a linha em `reservation_guest` (reserva inserida por SQL cru): ela nasce
    // aqui, antes de qualquer envio, para o job ter onde gravar o `fnrh_hospede_id` dele. Sem
    // ela, depois do REGISTER SENT o principal pareceria fora do governo (ADD_GUEST sem fim).
    const orphan = rows.find((r) => r.isPrimary && r.linkId === null);
    if (orphan) {
      const link = await tx.reservationGuest.upsert({
        where: {
          tenantId_reservationId_guestId: { tenantId, reservationId, guestId: orphan.guestId },
        },
        create: {
          tenantId,
          reservationId,
          guestId: orphan.guestId,
          isPrimary: true,
          position: 0,
        },
        update: {},
        select: { id: true },
      });
      orphan.linkId = link.id;
    }
    const { ready } = await loadReadiness(tx, tenantId, rows, reservation);
    guests = rows.map((r) => ({
      guestId: r.guestId,
      excluded: r.fnrhExcludedAt !== null,
      ready: ready.get(r.guestId) ?? false,
      hospedeId: r.fnrhHospedeId,
      checkedOutAt: r.fnrhCheckedOutAt,
    }));
  }

  const plan = planFnrh({
    connection: connection ? connection.status : 'NONE',
    autoSubmit: connection?.autoSubmit ?? false,
    manual,
    reservationStatus: reservation.status,
    rows: existing.map((r) => ({
      key: r.idempotencyKey,
      operation: r.operation,
      guestId: r.guestId,
      status: r.status,
    })),
    guests,
  });

  if (plan.blockPending) {
    await tx.fnrhSubmission.updateMany({
      where: { tenantId, reservationId, status: 'PENDING' },
      data: { status: 'BLOCKED', lastError: plan.blockPending },
    });
  }
  if (plan.cancelUnsent) {
    await tx.fnrhSubmission.updateMany({
      where: { tenantId, reservationId, status: { in: ['PENDING', 'BLOCKED', 'FAILED'] } },
      data: { status: 'CANCELLED' },
    });
  }

  const byKey = new Map(existing.map((r) => [r.idempotencyKey, r]));
  const now = opts.now ?? new Date();
  for (const u of plan.upserts) {
    const idempotencyKey = fnrhIdempotencyKey(reservationId, u.operation, u.guestId);
    const current = byKey.get(idempotencyKey);
    if (
      current &&
      !u.resetAttempts &&
      current.status === u.status &&
      (u.status === 'PENDING' || current.lastError === u.lastError)
    ) {
      continue; // Já está como deve: nem o `updated_at` muda.
    }
    const reset = u.resetAttempts ? { attempts: 0, nextAttemptAt: now } : {};
    if (current) {
      // Guarda otimista: o job `fnrh.submit` muda a linha (PROCESSING, SENT) sem a trava da
      // reserva. Se ela saiu do status lido, fica como o job deixou (nada some nem reenvia).
      await tx.fnrhSubmission.updateMany({
        where: { tenantId, idempotencyKey, status: current.status },
        data: { status: u.status, lastError: u.lastError, ...reset },
      });
    } else {
      await tx.fnrhSubmission.create({
        data: {
          tenantId,
          reservationId,
          guestId: u.guestId,
          operation: u.operation,
          status: u.status,
          lastError: u.lastError,
          idempotencyKey,
          nextAttemptAt: now,
        },
      });
    }
  }
}
