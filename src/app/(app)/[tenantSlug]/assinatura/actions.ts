'use server';

import { ZodError } from 'zod';

import type { ActionResult } from '@/lib/action-result';
import { RoomLimitError } from '@/modules/billing/gates';
import {
  BillingDocumentMissingError,
  createSubscriptionCharge,
  InvalidBillingDocumentError,
  OwnerNotFoundError,
  PlatformPaymentsUnavailableError,
  saveBillingDocument,
  SubscriptionChargeFailedError,
} from '@/modules/billing/subscription';
import {
  getSubscriptionChargeStatus,
  type ChargeStatus,
  type PixChargeView,
} from '@/modules/billing/subscription-view';
import { ForbiddenError, NotFoundError } from '@/server/auth/errors';

import { type ActionFailure, runMemberAction } from '../_lib/member-action';

const NO_PERMISSION = 'Só o dono do hotel pode gerenciar a assinatura.';
const GENERIC = 'Não foi possível concluir agora. Espere um pouco e tente de novo.';
const PAGE = 'assinatura';
const GUARD = { permission: 'billing.manage', denied: NO_PERMISSION, page: PAGE } as const;

function translate(error: unknown, at: number): ActionFailure {
  if (error instanceof ForbiddenError) return { ok: false, at, error: NO_PERMISSION };
  if (error instanceof NotFoundError) {
    return { ok: false, at, error: 'Não encontramos essa cobrança. Gere o Pix de novo.' };
  }
  if (error instanceof ZodError) {
    return { ok: false, at, error: 'Escolha um plano e se o pagamento é mensal ou anual.' };
  }
  if (
    error instanceof BillingDocumentMissingError ||
    error instanceof OwnerNotFoundError ||
    error instanceof InvalidBillingDocumentError ||
    error instanceof PlatformPaymentsUnavailableError ||
    error instanceof SubscriptionChargeFailedError ||
    error instanceof RoomLimitError
  ) {
    return { ok: false, at, error: error.message };
  }
  console.error('assinatura action: falha inesperada', error instanceof Error ? error.name : error);
  return { ok: false, at, error: GENERIC };
}

/** Guarda o CPF ou CNPJ do responsável pela cobrança. Nunca devolve os números. Só o dono. */
export async function saveBillingDocumentAction(
  tenantSlug: string,
  _prev: unknown,
  formData: FormData,
): Promise<ActionResult> {
  const result = await runMemberAction(
    tenantSlug,
    GUARD,
    (h) => saveBillingDocument(h, tenantSlug, { document: String(formData.get('document') ?? '') }),
    translate,
  );
  if (!result.ok) return result;
  return {
    ok: true,
    at: result.at,
    message: `${result.value.documentType === 'CNPJ' ? 'CNPJ' : 'CPF'} salvo.`,
  };
}

export type ChargeActionResult = ActionFailure | { ok: true; at: number; charge: PixChargeView };

/** Gera (ou devolve) o Pix da assinatura no plano e ciclo escolhidos. Só o dono. */
export async function createSubscriptionChargeAction(
  tenantSlug: string,
  input: { plan: string; billingCycle: string },
): Promise<ChargeActionResult> {
  const result = await runMemberAction(
    tenantSlug,
    GUARD,
    (h) => createSubscriptionCharge(h, tenantSlug, input),
    translate,
  );
  if (!result.ok) return result;
  const charge = result.value;
  // A cobrança foi encerrada durante a criação (outra a trocou): nenhum QR pagável volta.
  if (charge.status !== 'PENDING' || !charge.qrCode) {
    return {
      ok: false,
      at: result.at,
      error: 'O Pix foi trocado enquanto era gerado. Toque em "Gerar Pix" de novo.',
    };
  }
  return {
    ok: true,
    at: result.at,
    charge: {
      id: charge.id,
      amount: charge.amount,
      status: charge.status,
      qrCode: charge.qrCode,
      qrCodeBase64: charge.qrCodeBase64,
      expiresAt: charge.expiresAt?.toISOString() ?? null,
    },
  };
}

export type ChargeStatusResult = ActionFailure | { ok: true; at: number; status: ChargeStatus };

/** Status da cobrança; se ainda pendente, reconsulta o Mercado Pago. O cliente chama a cada 5 s. */
export async function getSubscriptionChargeStatusAction(
  tenantSlug: string,
  paymentId: string,
): Promise<ChargeStatusResult> {
  const result = await runMemberAction(
    tenantSlug,
    GUARD,
    (h) => getSubscriptionChargeStatus(h, tenantSlug, paymentId),
    translate,
  );
  if (!result.ok) return result;
  return { ok: true, at: result.at, status: result.value.status };
}
