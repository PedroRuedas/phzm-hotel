/**
 * Assinatura do hotel (Fase 6A), com sessão: documento do responsável pela cobrança e a cobrança
 * por Pix na conta Mercado Pago da plataforma. Só o Dono (`billing.manage`).
 *
 * Ordem da cobrança, sem HTTP dentro de transação (como em `payments/pix.ts`):
 * 1. transação curta: trava o hotel, devolve o `PENDING` igual e válido, ou encerra o diferente e
 *    grava a cobrança nova (`PENDING`), cujo id é a chave de idempotência e o `external_reference`;
 * 2. `createPix` no MP da plataforma, fora de transação;
 * 3. transação curta: grava id do MP, QR e vencimento.
 * Falha do MP marca a cobrança `CANCELLED` (motivo no audit) e relança.
 *
 * O CPF/CNPJ fica cifrado (`sealSecret`) e nunca vai para log ou audit.
 */
import { z } from 'zod';

import { getEnv } from '@/env';
import type { TenantStatus } from '@/generated/prisma/enums';
import { recordAudit } from '@/modules/audit/audit';
import { MpError } from '@/modules/payments/mp/client';
import { parseTaxDocument } from '@/modules/payments/cpf';
import { requireMembership } from '@/server/auth/session';
import { db } from '@/server/db/client';
import { withTenant } from '@/server/db/tenant';
import { openSecret, sealSecret } from '@/server/security/secrets';

import { pixBlockedByCard } from './card-rules';
import { RoomLimitError } from './gates';
import { chargeAmount, PLANS, ROOM_TOLERANCE, type BillingCycle, type PlanKey } from './plans';
import { getPlatformMp, type PlatformMp } from './platform-mp';
import { cancelPending } from './subscription-sync';

export {
  approveSubscriptionPayment,
  cancelPending,
  syncSubscriptionPayment,
  sweepSubscriptionPayments,
} from './subscription-sync';

/** Validade do Pix da assinatura. */
export const SUBSCRIPTION_PIX_TTL_MS = 24 * 60 * 60 * 1000;

export class BillingDocumentMissingError extends Error {
  constructor() {
    super('Informe o CPF ou CNPJ do responsável pela cobrança antes de gerar o Pix.');
    this.name = 'BillingDocumentMissingError';
  }
}

export class OwnerNotFoundError extends Error {
  constructor() {
    super('Não encontramos o usuário responsável pela cobrança. Entre novamente na sua conta.');
    this.name = 'OwnerNotFoundError';
  }
}

export class InvalidBillingDocumentError extends Error {
  constructor() {
    super('CPF ou CNPJ inválido. Confira os números.');
    this.name = 'InvalidBillingDocumentError';
  }
}

export class PlatformPaymentsUnavailableError extends Error {
  constructor() {
    super('O Pix automático da assinatura não está disponível agora. Use o pagamento manual.');
    this.name = 'PlatformPaymentsUnavailableError';
  }
}

export class PixBlockedByCardError extends Error {
  constructor() {
    super(
      'A cobrança automática no cartão já está ativa: não é preciso gerar Pix. Para pagar por Pix, cancele antes a cobrança no cartão.',
    );
    this.name = 'PixBlockedByCardError';
  }
}

export class SubscriptionChargeFailedError extends Error {
  constructor() {
    super('Não conseguimos gerar o Pix agora. Tente de novo em alguns minutos.');
    this.name = 'SubscriptionChargeFailedError';
  }
}

export type SubscriptionDeps = {
  now?: () => Date;
  /** Só para testes: cliente e token da plataforma (`null` = sem plataforma). */
  platform?: PlatformMp | null;
  /** Só para testes: substitui o `APP_URL` do ambiente na `notification_url`. */
  appUrl?: string;
};

export type SubscriptionCharge = {
  id: string;
  amount: number;
  qrCode: string | null;
  qrCodeBase64: string | null;
  expiresAt: Date | null;
  status: 'PENDING' | 'APPROVED' | 'EXPIRED' | 'CANCELLED';
};

const documentInput = z.object({ document: z.string().trim().min(1).max(32) });
const chargeInput = z.object({
  plan: z.enum(['ESSENCIAL', 'POUSADA', 'HOTEL']),
  billingCycle: z.enum(['MONTHLY', 'YEARLY']),
});

/** Guarda o CPF ou CNPJ do responsável pela cobrança (cifrado). Pode ser trocado depois. */
export async function saveBillingDocument(
  headers: Headers,
  tenantSlug: string,
  rawInput: unknown,
): Promise<{ documentType: 'CPF' | 'CNPJ' }> {
  const { tenantId, userId } = await requireMembership(headers, tenantSlug, 'billing.manage');
  const parsed = documentInput.safeParse(rawInput);
  const doc = parsed.success ? parseTaxDocument(parsed.data.document) : null;
  if (!doc) throw new InvalidBillingDocumentError();

  await withTenant(tenantId, async (tx) => {
    const data = { billingDocumentEnc: sealSecret(doc.digits), billingDocumentType: doc.type };
    await tx.subscription.upsert({
      where: { tenantId },
      create: { tenantId, ...data },
      update: data,
    });
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'subscription.document_saved',
      entity: 'subscription',
      entityId: tenantId,
      metadata: { documentType: doc.type },
    });
  });
  return { documentType: doc.type };
}

/** URL do webhook da plataforma; `null` com `APP_URL` local (o MP não alcança esta máquina). */
export function platformNotificationUrl(appUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(appUrl);
  } catch {
    return null;
  }
  if (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return null;
  return `${appUrl.replace(/\/+$/, '')}/api/webhooks/mercadopago/plataforma`;
}

/** "Joana Lima de Souza" → Joana / Lima de Souza; nome de uma palavra repete no sobrenome. */
function splitName(name: string): { firstName: string; lastName: string } {
  const parts = name.trim().split(/\s+/);
  const firstName = parts[0] || name;
  return { firstName, lastName: parts.slice(1).join(' ') || firstName };
}

function toCharge(row: {
  id: string;
  amount: number;
  qrCode: string | null;
  qrCodeBase64: string | null;
  expiresAt: Date | null;
  status: SubscriptionCharge['status'];
}): SubscriptionCharge {
  return {
    id: row.id,
    amount: row.amount,
    qrCode: row.qrCode,
    qrCodeBase64: row.qrCodeBase64,
    expiresAt: row.expiresAt,
    status: row.status,
  };
}

const CHARGE_SELECT = {
  id: true,
  amount: true,
  qrCode: true,
  qrCodeBase64: true,
  expiresAt: true,
  status: true,
  plan: true,
  billingCycle: true,
  providerPaymentId: true,
} as const;

/**
 * Gera (ou devolve) o Pix da assinatura no plano e ciclo escolhidos. Valem quando o pagamento
 * for aprovado. Recusas: sem plataforma, cartão `AUTHORIZED` com o hotel em dia
 * (`pixBlockedByCard`), sem documento, ou quartos ativos acima do plano com a tolerância (em todo
 * status, teste incluído).
 */
export async function createSubscriptionCharge(
  headers: Headers,
  tenantSlug: string,
  rawInput: unknown,
  deps: SubscriptionDeps = {},
): Promise<SubscriptionCharge> {
  const { tenantId, userId } = await requireMembership(headers, tenantSlug, 'billing.manage');
  const { plan, billingCycle } = chargeInput.parse(rawInput) as {
    plan: PlanKey;
    billingCycle: BillingCycle;
  };
  const platform = deps.platform === undefined ? getPlatformMp() : deps.platform;
  if (!platform) throw new PlatformPaymentsUnavailableError();
  const clock = deps.now ?? (() => new Date());

  const owner = await db.user.findUnique({
    where: { id: userId },
    select: { name: true, email: true },
  });
  if (!owner) throw new OwnerNotFoundError();

  // 1. Intenção, numa transação curta com o hotel travado (cobranças simultâneas se enfileiram).
  const intent = await withTenant(tenantId, async (tx) => {
    const locked = await tx.$queryRaw<{ status: TenantStatus }[]>`
      select status::text as status from tenant where id = ${tenantId}::uuid for update`;
    const subscription = await tx.subscription.findUnique({
      where: { tenantId },
      select: {
        founderDiscount: true,
        billingDocumentEnc: true,
        billingDocumentType: true,
        cardPreapproval: { select: { status: true } },
      },
    });
    // Mesma regra da página: com o cartão autorizado e o hotel em dia, o MP cobra sozinho.
    if (pixBlockedByCard(subscription?.cardPreapproval?.status, locked[0]!.status)) {
      throw new PixBlockedByCardError();
    }
    if (!subscription?.billingDocumentEnc || !subscription.billingDocumentType) {
      throw new BillingDocumentMissingError();
    }
    // Em todo status, teste incluído: pagar tira o hotel do teste, então vale o limite do plano
    // pago (D5). O limite do teste (Hotel + 2) vale só para cadastrar quartos.
    const limit = PLANS[plan].rooms + ROOM_TOLERANCE;
    const active = await tx.room.count({ where: { tenantId, active: true } });
    if (active > limit) {
      throw new RoomLimitError(
        limit,
        `Este plano permite até ${limit} quartos. Escolha um plano maior ou desative quartos excedentes.`,
      );
    }

    const now = clock();
    const existing = await tx.subscriptionPayment.findFirst({
      where: { tenantId, status: 'PENDING' },
      select: CHARGE_SELECT,
    });
    let toCancel: string | null = null;
    if (existing) {
      const same = existing.plan === plan && existing.billingCycle === billingCycle;
      const valid = !existing.expiresAt || existing.expiresAt.getTime() > now.getTime();
      if (same && valid && existing.providerPaymentId) {
        return { kind: 'existing' as const, charge: toCharge(existing) };
      }
      if (!(same && valid && !existing.providerPaymentId)) {
        await cancelPending(tx, tenantId, existing.id, same ? 'expired' : 'plan_changed');
        toCancel = existing.providerPaymentId;
      } else {
        // Mesma escolha, criação interrompida antes do MP responder: retoma com a mesma chave.
        return {
          kind: 'resume' as const,
          id: existing.id,
          amount: existing.amount,
          expiresAt: existing.expiresAt ?? new Date(now.getTime() + SUBSCRIPTION_PIX_TTL_MS),
          document: {
            type: subscription.billingDocumentType,
            digits: openSecret(subscription.billingDocumentEnc),
          },
          toCancel,
        };
      }
    }

    const amount = chargeAmount(plan, billingCycle, subscription.founderDiscount);
    const expiresAt = new Date(now.getTime() + SUBSCRIPTION_PIX_TTL_MS);
    const created = await tx.subscriptionPayment.create({
      data: {
        tenantId,
        plan,
        billingCycle,
        amount,
        method: 'PIX_MP',
        status: 'PENDING',
        expiresAt,
      },
      select: { id: true },
    });
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'subscription.charge_created',
      entity: 'subscription_payment',
      entityId: created.id,
      metadata: { plan, billingCycle, amount },
    });
    return {
      kind: 'resume' as const,
      id: created.id,
      amount,
      expiresAt,
      document: {
        type: subscription.billingDocumentType,
        digits: openSecret(subscription.billingDocumentEnc),
      },
      toCancel,
    };
  });
  if (intent.kind === 'existing') return intent.charge;

  // 2. HTTP fora de transação. O Pix antigo é cancelado no MP; se não der, a varredura ou o
  // webhook ainda aprovam um pagamento tardio dele (o dinheiro entrou).
  if (intent.toCancel) {
    try {
      await platform.client.cancelPayment(platform.accessToken, intent.toCancel);
    } catch (error) {
      const code = error instanceof MpError ? error.code : 'UNEXPECTED';
      console.error(JSON.stringify({ event: 'subscription.pix_cancel_failed', tenantId, code }));
    }
  }

  let created;
  try {
    created = await platform.client.createPix(platform.accessToken, {
      idempotencyKey: intent.id,
      externalReference: intent.id,
      amountCents: intent.amount,
      description: `Assinatura Phzm Hotel: plano ${PLANS[plan].label} ${
        billingCycle === 'YEARLY' ? 'anual' : 'mensal'
      }`,
      expiresAt: intent.expiresAt,
      notificationUrl: platformNotificationUrl(deps.appUrl ?? getEnv().APP_URL),
      payer: {
        email: owner.email,
        ...splitName(owner.name),
        documentType: intent.document.type,
        document: intent.document.digits,
      },
    });
  } catch (error) {
    const reason = error instanceof MpError ? error.code : 'UNEXPECTED';
    console.error(JSON.stringify({ event: 'subscription.pix_create_failed', tenantId, reason }));
    await withTenant(tenantId, (tx) => cancelPending(tx, tenantId, intent.id, 'create_failed'));
    throw new SubscriptionChargeFailedError();
  }

  // 3. Grava o que o MP devolveu. O id do MP é guardado sempre (um webhook tardio ainda acha a
  // cobrança); o QR, só se ela continua `PENDING`. Encerrada no meio do caminho (outra cobrança
  // a trocou), o Pix é cancelado no MP e nenhum QR pagável volta para a tela.
  const row = await withTenant(tenantId, async (tx) => {
    const { count } = await tx.subscriptionPayment.updateMany({
      where: { id: intent.id, tenantId, providerPaymentId: null, status: 'PENDING' },
      data: {
        providerPaymentId: created.id,
        qrCode: created.qrCode,
        qrCodeBase64: created.qrCodeBase64,
        expiresAt: created.dateOfExpiration ?? intent.expiresAt,
      },
    });
    if (count === 0) {
      await tx.subscriptionPayment.updateMany({
        where: { id: intent.id, tenantId, providerPaymentId: null },
        data: { providerPaymentId: created.id },
      });
    }
    return tx.subscriptionPayment.findFirstOrThrow({
      where: { id: intent.id, tenantId },
      select: CHARGE_SELECT,
    });
  });
  if (row.status === 'PENDING') return toCharge(row);

  if (row.providerPaymentId === created.id) {
    try {
      await platform.client.cancelPayment(platform.accessToken, created.id);
    } catch (error) {
      const code = error instanceof MpError ? error.code : 'UNEXPECTED';
      console.error(JSON.stringify({ event: 'subscription.pix_cancel_failed', tenantId, code }));
    }
  }
  console.error(JSON.stringify({ event: 'subscription.pix_closed_during_create', tenantId }));
  return { ...toCharge(row), qrCode: null, qrCodeBase64: null };
}
