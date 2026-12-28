/**
 * Ações do cartão "Ficha no governo (FNRH)" na ficha da reserva (spec Fase 5B §5.3.3 e §5.3.4).
 * Todas passam com o hotel suspenso (a ficha é obrigação legal) e nenhuma chama o governo: só
 * mexem na fila (`fnrh_submission`), que o job `fnrh.submit` envia.
 *
 * - `submitFnrh` ("Enviar ao governo", `frontdesk.operate`): `reconcileFnrh` com `manual`, que
 *   cria as linhas mesmo sem o envio automático e reativa as `FAILED`/`CANCELLED`.
 * - `resubmitFnrh` ("Reenviar", `frontdesk.operate`): uma linha `FAILED` volta a `PENDING` com
 *   as tentativas zeradas.
 * - `cancelFnrhSubmission` ("Não enviar", `reservations.write`, com motivo): a linha não enviada
 *   vira `CANCELLED`; no `REGISTER`, a regra 6 leva junto o resto que não foi enviado.
 * - `excludeFnrhGuest` ("Não enviar este hóspede ao governo", `reservations.write`, com motivo):
 *   o acompanhante sai do envio (o principal não pode).
 *
 * Todas travam a reserva (a mesma trava do check-in, da ficha e do job) e gravam com a guarda do
 * status lido. O motivo é texto livre: fica na linha do hóspede excluído, nunca no audit.
 */
import { z } from 'zod';

import type { FnrhSubmissionStatus } from '@/generated/prisma/enums';
import { recordAudit } from '@/modules/audit/audit';
import { reservationGuests } from '@/modules/guests/reservation-guests';
import { InvalidTransitionError, lockReservation } from '@/modules/reservations/shared';
import { NotFoundError } from '@/server/auth/errors';
import { requireMembership } from '@/server/auth/session';
import { withTenant, type TenantTx } from '@/server/db/tenant';

import { reconcileFnrh } from './enqueue';

export const FNRH_NOT_CONNECTED =
  'Conecte a FNRH em Configurações antes de enviar. Quem conecta é o dono ou o gerente.';
export const FNRH_NEEDS_RECONNECT =
  'O governo recusou a chave da FNRH. Conecte de novo em Configurações antes de enviar.';
export const FNRH_BEFORE_CHECK_IN = 'A ficha vai ao governo depois do check-in.';
export const FNRH_ONLY_FAILED = 'Só um envio com erro pode ser reenviado.';
export const FNRH_NOT_CANCELLABLE = 'Este envio já foi feito ou cancelado.';
export const FNRH_PRIMARY_ALWAYS = 'O hóspede principal sempre vai ao governo.';
export const FNRH_GUEST_ALREADY_SENT = 'Este hóspede já foi enviado ao governo.';
export const FNRH_REASON = 'Escreva o motivo, de 3 a 200 caracteres.';

/**
 * O motivo de "Não enviar": 3 a 200 caracteres, depois de tirar os espaços das pontas. Erro
 * `custom` com a mensagem em pt-BR (a moldura das actions mostra ela no campo `reason`).
 */
const reason = z
  .string()
  .trim()
  .refine((text) => text.length >= 3 && text.length <= 200, FNRH_REASON);

const UNSENT: readonly FnrhSubmissionStatus[] = ['PENDING', 'BLOCKED', 'FAILED'];

const reservationInput = z.object({ reservationId: z.uuid() });
const submissionInput = z.object({ submissionId: z.uuid() });
const cancelInput = z.object({ submissionId: z.uuid(), reason });
const excludeInput = z.object({ reservationId: z.uuid(), guestId: z.uuid(), reason });

export type SubmitFnrhInput = z.input<typeof reservationInput>;
export type ResubmitFnrhInput = z.input<typeof submissionInput>;
export type CancelFnrhSubmissionInput = z.input<typeof cancelInput>;
export type ExcludeFnrhGuestInput = z.input<typeof excludeInput>;

/** Id malformado é como inexistente: 404, sem dizer mais. O motivo curto é erro do campo. */
function parseIds<T>(schema: z.ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const onReason = parsed.error.issues.every((issue) => issue.path[0] === 'reason');
  if (onReason) throw parsed.error;
  throw new NotFoundError();
}

/** A linha da fila do hotel, com a reserva travada antes de ler o status. */
async function lockedSubmission(tx: TenantTx, tenantId: string, submissionId: string) {
  const found = await tx.fnrhSubmission.findFirst({
    where: { tenantId, id: submissionId },
    select: { reservationId: true },
  });
  if (!found) throw new NotFoundError();
  const { status: reservationStatus } = await lockReservation(tx, tenantId, found.reservationId);
  const row = await tx.fnrhSubmission.findFirst({
    where: { tenantId, id: submissionId },
    select: { id: true, reservationId: true, operation: true, status: true },
  });
  if (!row) throw new NotFoundError();
  return { row, reservationStatus };
}

/**
 * "Enviar ao governo": cria ou reativa os envios da reserva (`reconcileFnrh` com `manual`). Sem
 * conexão, com a chave recusada ou antes do check-in, recusa com o motivo em palavras.
 */
export async function submitFnrh(
  headers: Headers,
  slug: string,
  raw: SubmitFnrhInput,
  now: Date = new Date(),
): Promise<void> {
  const { userId, tenantId } = await requireMembership(headers, slug, 'frontdesk.operate', {
    allowWhenSuspended: true,
  });
  const { reservationId } = parseIds(reservationInput, raw);
  await withTenant(tenantId, async (tx) => {
    const { status } = await lockReservation(tx, tenantId, reservationId);
    const connection = await tx.fnrhConnection.findFirst({
      where: { tenantId },
      select: { status: true },
    });
    if (!connection) throw new InvalidTransitionError(status, null, FNRH_NOT_CONNECTED);
    if (connection.status !== 'CONNECTED') {
      throw new InvalidTransitionError(status, null, FNRH_NEEDS_RECONNECT);
    }
    if (status !== 'CHECKED_IN' && status !== 'CHECKED_OUT') {
      throw new InvalidTransitionError(status, null, FNRH_BEFORE_CHECK_IN);
    }
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'fnrh.resubmitted',
      entity: 'reservation',
      entityId: reservationId,
      metadata: { reservationId },
    });
    await reconcileFnrh(tx, tenantId, reservationId, { manual: true, now });
  });
}

/** "Reenviar": a linha `FAILED` volta à fila com as tentativas zeradas. Outro status: recusa. */
export async function resubmitFnrh(
  headers: Headers,
  slug: string,
  raw: ResubmitFnrhInput,
  now: Date = new Date(),
): Promise<void> {
  const { userId, tenantId } = await requireMembership(headers, slug, 'frontdesk.operate', {
    allowWhenSuspended: true,
  });
  const { submissionId } = parseIds(submissionInput, raw);
  await withTenant(tenantId, async (tx) => {
    const { row, reservationStatus } = await lockedSubmission(tx, tenantId, submissionId);
    if (row.status !== 'FAILED') {
      throw new InvalidTransitionError(reservationStatus, null, FNRH_ONLY_FAILED);
    }
    await tx.fnrhSubmission.updateMany({
      where: { tenantId, id: row.id, status: 'FAILED' },
      data: { status: 'PENDING', attempts: 0, nextAttemptAt: now, lastError: null },
    });
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'fnrh.resubmitted',
      entity: 'fnrh_submission',
      entityId: row.id,
      metadata: { submissionId: row.id },
    });
    // A ficha pode ter ficado incompleta (ou a conexão caído) desde o erro: a regra decide.
    await reconcileFnrh(tx, tenantId, row.reservationId, { now });
  });
}

/**
 * "Não enviar": a linha ainda não enviada vira `CANCELLED`. No `REGISTER`, o `reconcileFnrh`
 * (regra 6) cancela junto o que não foi enviado da reserva. O motivo é pedido e validado, mas
 * não é gravado: nem na linha (a 5B tem migração única) nem no audit (texto livre). Spec §5.3.4.
 */
export async function cancelFnrhSubmission(
  headers: Headers,
  slug: string,
  raw: CancelFnrhSubmissionInput,
  now: Date = new Date(),
): Promise<void> {
  const { userId, tenantId } = await requireMembership(headers, slug, 'reservations.write', {
    allowWhenSuspended: true,
  });
  const { submissionId } = parseIds(cancelInput, raw);
  await withTenant(tenantId, async (tx) => {
    const { row, reservationStatus } = await lockedSubmission(tx, tenantId, submissionId);
    if (!UNSENT.includes(row.status)) {
      throw new InvalidTransitionError(reservationStatus, null, FNRH_NOT_CANCELLABLE);
    }
    await tx.fnrhSubmission.updateMany({
      where: { tenantId, id: row.id, status: row.status },
      data: { status: 'CANCELLED' },
    });
    if (row.operation === 'REGISTER') {
      // A regra 6 do `reconcileFnrh` faz o mesmo, mas só com a conexão de pé: sem ela, as
      // linhas paradas da reserva ficariam esperando um registro que não vai sair.
      await tx.fnrhSubmission.updateMany({
        where: {
          tenantId,
          reservationId: row.reservationId,
          status: { in: [...UNSENT] },
        },
        data: { status: 'CANCELLED' },
      });
    }
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'fnrh.cancelled',
      entity: 'fnrh_submission',
      entityId: row.id,
      metadata: { submissionId: row.id, operation: row.operation },
    });
    await reconcileFnrh(tx, tenantId, row.reservationId, { now });
  });
}

/**
 * "Não enviar este hóspede ao governo": o acompanhante sai do envio, com o motivo na linha dele.
 * O principal e quem já foi (ou está indo) ao governo: recusa.
 */
export async function excludeFnrhGuest(
  headers: Headers,
  slug: string,
  raw: ExcludeFnrhGuestInput,
  now: Date = new Date(),
): Promise<void> {
  const { userId, tenantId } = await requireMembership(headers, slug, 'reservations.write', {
    allowWhenSuspended: true,
  });
  const { reservationId, guestId, reason: why } = parseIds(excludeInput, raw);
  await withTenant(tenantId, async (tx) => {
    const { status } = await lockReservation(tx, tenantId, reservationId);
    const rows = await reservationGuests(tx, tenantId, reservationId);
    const row = rows.find((r) => r.guestId === guestId);
    if (!row) throw new NotFoundError();
    if (row.isPrimary || !row.linkId) {
      throw new InvalidTransitionError(status, null, FNRH_PRIMARY_ALWAYS);
    }
    // Em voo (`PROCESSING`) conta como enviado: o job pode estar incluindo agora. O `REGISTER`
    // não tem `guest_id` (leva todos os hóspedes): em `PROCESSING`, o corpo já foi montado com
    // este acompanhante e o job vai gravar o `fnrh_hospede_id` dele quando voltar.
    const inFlight = await tx.fnrhSubmission.count({
      where: {
        tenantId,
        reservationId,
        OR: [
          { guestId, status: { in: ['SENT', 'PROCESSING'] } },
          { operation: 'REGISTER', status: 'PROCESSING' },
        ],
      },
    });
    if (row.fnrhHospedeId || inFlight > 0) {
      throw new InvalidTransitionError(status, null, FNRH_GUEST_ALREADY_SENT);
    }
    await tx.reservationGuest.updateMany({
      where: { tenantId, id: row.linkId },
      data: { fnrhExcludedAt: now, fnrhExcludedReason: why },
    });
    await tx.fnrhSubmission.updateMany({
      where: { tenantId, reservationId, guestId, status: { in: [...UNSENT] } },
      data: { status: 'CANCELLED' },
    });
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'fnrh.guest_excluded',
      entity: 'guest',
      entityId: guestId,
      metadata: { guestId },
    });
    await reconcileFnrh(tx, tenantId, reservationId, { now });
  });
}
