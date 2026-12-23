'use server';

import { randomUUID } from 'node:crypto';

import { revalidatePath } from 'next/cache';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { ZodError } from 'zod';

import type { ActionResult, ActionState } from '@/lib/action-result';
import { InvalidMoneyError, parseBRL } from '@/lib/money';
import {
  CardCancelFailedError,
  CardSubscriptionUnavailableError,
} from '@/modules/billing/card-subscription';
import {
  cancelCardSubscriptionAdmin,
  confirmManualPayment,
  extendTrial,
  requirePlatformAdmin,
  setFounderDiscount,
  TrialAlreadyEndedByPaymentError,
  TrialExtensionBlockedError,
} from '@/modules/billing/platform-admin';
import { NotFoundError } from '@/server/auth/errors';

const PAGE = '/admin/assinaturas';
const GENERIC = 'Não foi possível concluir agora. Espere um pouco e tente de novo.';

/**
 * Toda action confere o administrador antes de qualquer coisa: fora da lista ou sem sessão,
 * `notFound()`, igual à página (a rota "não existe"). Depois, o serviço confere de novo.
 */
async function runAdminAction(run: (h: Headers) => Promise<string>): Promise<ActionResult> {
  const requestHeaders = await headers();
  try {
    await requirePlatformAdmin(requestHeaders);
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    throw error;
  }
  const at = Date.now();
  try {
    const message = await run(requestHeaders);
    revalidatePath(PAGE);
    return { ok: true, at, message };
  } catch (error) {
    if (error instanceof NotFoundError) {
      return { ok: false, at, error: 'Não encontramos esse hotel. Recarregue a página.' };
    }
    if (error instanceof ZodError) {
      return { ok: false, at, error: 'Confira os campos e tente de novo.' };
    }
    if (
      error instanceof InvalidMoneyError ||
      error instanceof TrialAlreadyEndedByPaymentError ||
      error instanceof TrialExtensionBlockedError ||
      error instanceof CardCancelFailedError ||
      error instanceof CardSubscriptionUnavailableError
    ) {
      return { ok: false, at, error: error.message };
    }
    console.error('admin/assinaturas', error instanceof Error ? error.name : 'erro');
    return { ok: false, at, error: GENERIC };
  }
}

function text(formData: FormData, key: string): string {
  return String(formData.get(key) ?? '').trim();
}

type ManualPaymentActionResult = ActionResult & { nextIdempotencyKey?: string };

/** Marca como pago um Pix recebido na chave da Phzm. O valor chega em reais e vira centavos. */
export async function confirmManualPaymentAction(
  prev: ManualPaymentActionResult | null,
  formData: FormData,
): Promise<ManualPaymentActionResult> {
  const result = await runAdminAction(async (h) => {
    const amount = parseBRL(text(formData, 'amount'));
    await confirmManualPayment(h, {
      tenantId: text(formData, 'tenantId'),
      plan: text(formData, 'plan'),
      billingCycle: text(formData, 'billingCycle'),
      amount,
      idempotencyKey: text(formData, 'idempotencyKey'),
    });
    return 'Pagamento confirmado. O período do hotel foi atualizado.';
  });
  return {
    ...result,
    nextIdempotencyKey: result.ok ? randomUUID() : prev?.nextIdempotencyKey,
  };
}

/** Liga (`on=true`) ou desliga o preço de fundador. */
export async function setFounderDiscountAction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionResult> {
  return runAdminAction(async (h) => {
    const on = text(formData, 'on') === 'true';
    const result = await setFounderDiscount(h, { tenantId: text(formData, 'tenantId'), on });
    const base = on ? 'Preço de fundador ligado.' : 'Preço de fundador desligado.';
    if (result.card === 'updated') {
      return `${base} O valor do cartão foi atualizado no Mercado Pago.`;
    }
    if (result.card === 'pending') {
      return `${base} O Mercado Pago não aceitou o valor novo do cartão: ele aparece como pendente.`;
    }
    return base;
  });
}

/** Soma de 1 a 60 dias ao fim do teste. */
export async function extendTrialAction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionResult> {
  return runAdminAction(async (h) => {
    const raw = text(formData, 'days');
    const days = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
    await extendTrial(h, { tenantId: text(formData, 'tenantId'), days });
    return `Teste estendido em ${days} ${days === 1 ? 'dia' : 'dias'}.`;
  });
}

/** Cancela a cobrança automática no cartão do hotel. O período já pago continua. */
export async function cancelCardSubscriptionAdminAction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionResult> {
  return runAdminAction(async (h) => {
    const outcome = await cancelCardSubscriptionAdmin(h, { tenantId: text(formData, 'tenantId') });
    return outcome === 'CANCELLED'
      ? 'Cobrança automática cancelada.'
      : 'Este hotel não tem cobrança automática ativa.';
  });
}
