/**
 * Pix do Mercado Pago do sinal de uma reserva: como o hotel recebe (`paymentModeFor`) e a
 * criação do Pix (`ensurePixForReservation`), usada pela reserva do site logo depois do commit
 * e pela tela do token (pagador do link do balcão, "Tentar de novo").
 *
 * Ordem da criação, sem HTTP dentro de transação:
 * 1. transação curta: trava a reserva, exige `PENDING` e grava o `Payment` (DEPOSIT, PIX_MP,
 *    PENDING), cujo id é a chave de idempotência e o `external_reference` no MP;
 * 2. `createPix` no MP, fora de transação;
 * 3. transação curta: grava id do MP, QR, status bruto e vencimento.
 * Falha do MP marca o pagamento `REJECTED` (motivo no audit); um 401 também marca a conexão
 * `NEEDS_RECONNECT`. A reserva nunca é desfeita por causa do Pix.
 */
import { getEnv } from '@/env';
import { recordAudit } from '@/modules/audit/audit';
import { lockReservation } from '@/modules/reservations/shared';
import { getSettings } from '@/modules/settings/settings';
import { NotFoundError } from '@/server/auth/errors';
import { withTenant, type TenantTx } from '@/server/db/tenant';
import { openSecret } from '@/server/security/secrets';

import { getMpAccess, markNeedsReconnect } from './mp-access';
import { MpError, type MpClient } from './mp/client';
import { getMpClient } from './mp/get-client';

export type PaymentMode = 'MP' | 'MANUAL' | 'NONE';

export type PixDeps = {
  now?: () => Date;
  mp?: MpClient;
  /** Só para testes: substitui o `APP_URL` do ambiente na `notification_url`. */
  appUrl?: string;
};

export type PixPayer = { cpf: string; email: string };

export type EnsurePixResult =
  | { ok: true; paymentId: string }
  | { ok: false; reason: 'NO_MP' | 'NEEDS_PAYER' | 'MP_FAILED' | 'NOT_PAYABLE' };

const MINUTE_MS = 60_000;
/** O MP exige vencimento a pelo menos 30 min; 5 min de folga (ruling R7). */
const MP_MIN_EXPIRY_MS = 35 * MINUTE_MS;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Como o hotel recebe o sinal pelo site: `MP` com a conta do Mercado Pago de pé, `MANUAL`
 * com chave Pix (e tipo) configurada, senão `NONE` (o site não vende).
 */
export async function paymentModeFor(
  tenantId: string,
  deps: Pick<PixDeps, 'now'> = {},
): Promise<PaymentMode> {
  if (await getMpAccess(tenantId, { now: deps.now })) return 'MP';
  const settings = await withTenant(tenantId, (tx) => getSettings(tx, tenantId));
  return paymentModeOf(false, settings);
}

/** A mesma regra de `paymentModeFor`, para quem já leu as configurações. */
export function paymentModeOf(
  mpConnected: boolean,
  settings: { pixKey: string | null; pixKeyType: string | null },
): PaymentMode {
  if (mpConnected) return 'MP';
  return settings.pixKey && settings.pixKeyType ? 'MANUAL' : 'NONE';
}

/** Vencimento do Pix: o prazo da reserva, mas nunca antes de agora + 35 min (mínimo do MP). */
export function pixExpiresAt(holdExpiresAt: Date | null, now: Date): Date {
  const floor = now.getTime() + MP_MIN_EXPIRY_MS;
  return new Date(Math.max(holdExpiresAt?.getTime() ?? 0, floor));
}

/** URL do webhook do hotel; `null` com `APP_URL` local (o MP não alcança esta máquina). */
export function notificationUrlFor(tenantId: string, appUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(appUrl);
  } catch {
    return null;
  }
  if (LOCAL_HOSTS.has(url.hostname)) return null;
  return `${appUrl.replace(/\/+$/, '')}/api/webhooks/mercadopago/${tenantId}`;
}

/** "Joana Lima de Souza" → Joana / Lima de Souza; nome de uma palavra repete no sobrenome. */
function splitName(name: string): { firstName: string; lastName: string } {
  const parts = name.trim().split(/\s+/);
  const firstName = parts[0] ?? name;
  return { firstName, lastName: parts.slice(1).join(' ') || firstName };
}

type OpenPix = { id: string; amount: number; qrCode: string | null };

/**
 * Pix do MP aberto e reaproveitável. Um `PENDING` que o MP já diz `approved` (valor
 * divergente, à espera do hotel) não conta: o QR de um Pix pago nunca volta para a tela.
 */
function findOpenPix(tx: TenantTx, tenantId: string, reservationId: string) {
  return tx.payment.findFirst({
    where: {
      tenantId,
      reservationId,
      kind: 'DEPOSIT',
      method: 'PIX_MP',
      status: 'PENDING',
      OR: [{ providerStatus: null }, { providerStatus: { not: 'approved' } }],
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true, amount: true, qrCode: true },
  });
}

/**
 * O hóspede já pagou um Pix desta reserva com valor que não bate com o sinal: ele virou
 * "Pix sem quarto" (`APPROVED` + `orphan`), ou ficou `PENDING` com o MP dizendo `approved`
 * (linhas anteriores à T7). Não se cria outro Pix, para ninguém pagar duas vezes.
 */
async function hasPaidPixInReview(
  tx: TenantTx,
  tenantId: string,
  reservationId: string,
): Promise<boolean> {
  const row = await tx.payment.findFirst({
    where: {
      tenantId,
      reservationId,
      kind: 'DEPOSIT',
      method: 'PIX_MP',
      OR: [
        { status: 'PENDING', providerStatus: 'approved' },
        { status: 'APPROVED', orphan: true },
      ],
    },
    select: { id: true },
  });
  return row !== null;
}

/**
 * O Pix foi criado no MP, mas a reserva (ou o pagamento) fechou enquanto o MP respondia: o
 * QR não é gravado, o pagamento local não fica `PENDING` para sempre (vira `EXPIRED`) e guarda
 * o id do MP, para a sincronização achar uma aprovação que escape do cancelamento.
 */
async function closeUnstored(
  tx: TenantTx,
  tenantId: string,
  reservationId: string,
  paymentId: string,
  created: { id: string; status: string },
): Promise<void> {
  const { count } = await tx.payment.updateMany({
    where: { id: paymentId, tenantId, status: 'PENDING', providerPaymentId: null },
    data: { status: 'EXPIRED', providerPaymentId: created.id, providerStatus: created.status },
  });
  if (count > 0) {
    await recordAudit(tx, {
      actorUserId: null,
      action: 'payment.pix_expired',
      entity: 'payment',
      entityId: paymentId,
      metadata: { reservationId, reason: 'closed_during_create' },
    });
    return;
  }
  // Já encerrado por outro caminho (ex.: `cancelOpenPix`) antes do id do MP chegar.
  await tx.payment.updateMany({
    where: { id: paymentId, tenantId, providerPaymentId: null, status: { not: 'PENDING' } },
    data: { providerPaymentId: created.id },
  });
}

/**
 * Garante um Pix do MP aberto para o sinal da reserva. Reaproveita o PIX_MP PENDING que já
 * tem QR; um PENDING sem QR (criação interrompida) é retomado com a mesma chave de
 * idempotência, então o MP devolve o mesmo Pix. Sem `payer`, usa o CPF guardado (cifrado) e o
 * e-mail do hóspede. Recusas: `NO_MP` (conta não conectada), `NEEDS_PAYER` (falta CPF ou
 * e-mail), `NOT_PAYABLE` (reserva fora de `PENDING`, sem sinal ou com um Pix já pago à espera
 * do hotel) e `MP_FAILED`.
 */
export async function ensurePixForReservation(
  tenantId: string,
  reservationId: string,
  payer?: PixPayer,
  deps: PixDeps = {},
): Promise<EnsurePixResult> {
  const clock = deps.now ?? (() => new Date());
  const access = await getMpAccess(tenantId, { now: clock });
  if (!access) return { ok: false, reason: 'NO_MP' };

  const state = await withTenant(tenantId, async (tx) => {
    const reservation = await tx.reservation.findFirst({
      where: { tenantId, id: reservationId },
      select: {
        status: true,
        code: true,
        depositAmount: true,
        holdExpiresAt: true,
        guest: { select: { name: true, email: true, cpfEnc: true } },
      },
    });
    if (!reservation) return null;
    return {
      reservation,
      open: await findOpenPix(tx, tenantId, reservationId),
      inReview: await hasPaidPixInReview(tx, tenantId, reservationId),
    };
  });
  if (!state) throw new NotFoundError();
  const { reservation } = state;
  if (reservation.status !== 'PENDING' || reservation.depositAmount <= 0 || state.inReview) {
    return { ok: false, reason: 'NOT_PAYABLE' };
  }
  if (state.open?.qrCode) return { ok: true, paymentId: state.open.id };

  const cpf =
    payer?.cpf ?? (reservation.guest.cpfEnc ? openSecret(reservation.guest.cpfEnc) : null);
  const email = payer?.email ?? reservation.guest.email;
  if (!cpf || !email) return { ok: false, reason: 'NEEDS_PAYER' };

  // 1. O pagamento local nasce antes do MP: o id dele é a chave de idempotência.
  const intent = await withTenant(
    tenantId,
    async (tx): Promise<{ payment: OpenPix; ready: boolean } | null> => {
      const locked = await lockReservation(tx, tenantId, reservationId);
      if (locked.status !== 'PENDING') return null;
      if (await hasPaidPixInReview(tx, tenantId, reservationId)) return null;
      const open = await findOpenPix(tx, tenantId, reservationId);
      if (open) return { payment: open, ready: Boolean(open.qrCode) };
      const payment = await tx.payment.create({
        data: {
          tenantId,
          reservationId,
          kind: 'DEPOSIT',
          method: 'PIX_MP',
          status: 'PENDING',
          amount: reservation.depositAmount,
          providerAccountId: access.mpUserId,
        },
        select: { id: true, amount: true, qrCode: true },
      });
      return { payment, ready: false };
    },
  );
  if (!intent) return { ok: false, reason: 'NOT_PAYABLE' };
  if (intent.ready) return { ok: true, paymentId: intent.payment.id };
  const paymentId = intent.payment.id;

  // 2. HTTP fora de transação.
  const now = clock();
  const expiresAt = pixExpiresAt(reservation.holdExpiresAt, now);
  const mp = deps.mp ?? getMpClient();
  let created;
  try {
    created = await mp.createPix(access.accessToken, {
      idempotencyKey: paymentId,
      externalReference: paymentId,
      amountCents: intent.payment.amount,
      description: `Sinal da reserva ${reservation.code}`,
      expiresAt,
      notificationUrl: notificationUrlFor(tenantId, deps.appUrl ?? getEnv().APP_URL),
      payer: { email, documentType: 'CPF', document: cpf, ...splitName(reservation.guest.name) },
    });
  } catch (error) {
    const reason = error instanceof MpError ? error.code : 'UNEXPECTED';
    console.error(JSON.stringify({ event: 'payments.pix_create_failed', tenantId, reason }));
    await withTenant(tenantId, async (tx) => {
      await lockReservation(tx, tenantId, reservationId);
      const { count } = await tx.payment.updateMany({
        where: { id: paymentId, tenantId, status: 'PENDING', providerPaymentId: null },
        data: { status: 'REJECTED' },
      });
      if (count === 0) return;
      await recordAudit(tx, {
        actorUserId: null,
        action: 'payment.pix_failed',
        entity: 'payment',
        entityId: paymentId,
        metadata: { reservationId, reason },
      });
    });
    if (reason === 'UNAUTHORIZED') await markNeedsReconnect(tenantId, 'pix_unauthorized');
    return { ok: false, reason: 'MP_FAILED' };
  }

  // 3. Grava o que o MP devolveu, se a reserva ainda espera o sinal e o pagamento continua
  // aberto e sem Pix gravado (outra retomada com a mesma chave pode ter gravado antes: o MP
  // devolveu o mesmo Pix, e só a primeira gravação conta e audita).
  const stored = await withTenant(tenantId, async (tx): Promise<'stored' | 'same' | 'closed'> => {
    const locked = await lockReservation(tx, tenantId, reservationId);
    if (locked.status !== 'PENDING') {
      await closeUnstored(tx, tenantId, reservationId, paymentId, created);
      return 'closed';
    }
    const { count } = await tx.payment.updateMany({
      where: { id: paymentId, tenantId, status: 'PENDING', providerPaymentId: null },
      data: {
        providerPaymentId: created.id,
        qrCode: created.qrCode,
        qrCodeBase64: created.qrCodeBase64,
        providerStatus: created.status,
        expiresAt: created.dateOfExpiration ?? expiresAt,
      },
    });
    if (count === 0) {
      const row = await tx.payment.findFirst({
        where: { id: paymentId, tenantId },
        select: { status: true, providerPaymentId: true },
      });
      if (row?.status === 'PENDING' && row.providerPaymentId === created.id) return 'same';
      await closeUnstored(tx, tenantId, reservationId, paymentId, created);
      return 'closed';
    }
    await recordAudit(tx, {
      actorUserId: null,
      action: 'payment.pix_created',
      entity: 'payment',
      entityId: paymentId,
      metadata: { reservationId, amount: intent.payment.amount },
    });
    return 'stored';
  });
  if (stored === 'closed') {
    // Encerrado enquanto o MP respondia (reserva confirmada à mão, cancelada ou vencida, ou o
    // pagamento fechado): o Pix novo não pode ficar pagável. Cancela no MP (melhor esforço;
    // a varredura cuida do resto) e não grava o QR.
    await mp.cancelPayment(access.accessToken, created.id).catch(() => undefined);
    return { ok: false, reason: 'NOT_PAYABLE' };
  }
  return { ok: true, paymentId };
}
