import { recordAudit } from '@/modules/audit/audit';
import { pendingBaseChanged } from '@/modules/billing/card-rules';
import { syncAuthorizedPayment, syncCardSubscription } from '@/modules/billing/card-sync';
import { getPlatformMp, type PlatformMp } from '@/modules/billing/platform-mp';
import { paidUntilFrom } from '@/modules/billing/state';
import { MpError, type Preapproval } from '@/modules/payments/mp/client';
import { ownerQuery, type OwnerQuery } from '@/server/db/owner';
import { withTenant } from '@/server/db/tenant';

import { reportJobError } from '../sentry';

export type CardSweepResult = {
  synced: number;
  credited: number;
  cancelled: number;
  failed: number;
};

export type CardSweepDeps = { now?: () => Date; platform?: PlatformMp | null };

const QUEUE = 'billing.card-sweep';
const DAY = 24 * 60 * 60 * 1000;
/** Linhas por consulta da owner. */
const BATCH = 100;
/** Cobranças e preapprovals cancelados conferidos para trás (cobrança tardia). */
const WINDOW_MS = 45 * DAY;
/** Um `PENDING` que o Dono não concluiu em 7 dias é cancelado. */
const PENDING_MAX_AGE_MS = 7 * DAY;

type ListedRow = { id: string; tenant_id: string; preapproval_id: string };

type CancelReason = 'expired' | 'expired_not_found' | 'base_changed' | 'base_changed_not_found';

/** Falha de um preapproval, para o Sentry: só ids e o código do MP, nunca a resposta. */
class CardSweepRowError extends Error {
  constructor(cardId: string, tenantId: string, code: string) {
    super(`billing.card-sweep falhou no preapproval ${cardId} do hotel ${tenantId} (${code})`);
    this.name = 'CardSweepRowError';
  }
}

function errorCode(error: unknown): string {
  if (error instanceof MpError) return error.code;
  return error instanceof Error ? error.name : 'UNEXPECTED';
}

/**
 * Job `billing.card-sweep` (a cada 30 min, spec 6B §5.4). Um webhook perdido no cartão é uma
 * renovação perdida: a varredura reconsulta o MP da plataforma, com ou sem a flag do cartão.
 *
 * A owner só lista os preapprovals (`PENDING`, `AUTHORIZED`, `PAUSED` e os `CANCELLED` há menos de
 * 45 dias), em lotes de 100; o trabalho de cada um roda em `withTenant`:
 * 1. `syncCardSubscription` (status, valor);
 * 2. fora de `PENDING`, as cobranças dos últimos 45 dias ainda sem linha vão para
 *    `syncAuthorizedPayment` (o crédito é único por cobrança);
 * 3. `PENDING` criado há mais de 7 dias, ou cujo vencimento mudou depois da criação (um Pix pago,
 *    um teste estendido: `pendingBaseChanged`), é cancelado no MP e marcado `CANCELLED`, mas só se
 *    uma nova consulta logo antes ainda diz `pending` (o Dono pode ter concluído o checkout depois
 *    do passo 1; aí o sync grava o estado novo). `NOT_FOUND` na consulta ou no cancelamento também
 *    fecha a linha (não existe lá). Outro erro do MP deixa a linha como está.
 *
 * Erro de um preapproval não para os outros; no fim, `failed > 0` faz o job falhar.
 */
export async function runCardSweep(
  deps: CardSweepDeps = {},
  ownerDb: OwnerQuery = ownerQuery(),
): Promise<CardSweepResult> {
  const result: CardSweepResult = { synced: 0, credited: 0, cancelled: 0, failed: 0 };
  const platform = deps.platform === undefined ? getPlatformMp() : deps.platform;
  if (!platform) return result;
  const clock = deps.now ?? (() => new Date());
  const since = new Date(clock().getTime() - WINDOW_MS);

  let after: string | null = null;
  for (;;) {
    const page: { rows: ListedRow[] } = await ownerDb.query<ListedRow>(
      `select id::text as id, tenant_id::text as tenant_id, preapproval_id
         from card_preapproval
        where (status in ('PENDING', 'AUTHORIZED', 'PAUSED')
               or (status = 'CANCELLED' and cancelled_at > $1))
          and ($2::uuid is null or id > $2::uuid)
        order by id
        limit ${BATCH}`,
      [since, after],
    );
    for (const row of page.rows) {
      try {
        await sweepOne(row, platform, clock, since, result);
      } catch (error) {
        result.failed += 1;
        const code = errorCode(error);
        console.error(
          JSON.stringify({
            event: 'subscription.card_sweep_failed',
            tenantId: row.tenant_id,
            cardId: row.id,
            code,
          }),
        );
        reportJobError(QUEUE, new CardSweepRowError(row.id, row.tenant_id, code));
      }
    }
    if (page.rows.length < BATCH) break;
    after = page.rows[page.rows.length - 1]!.id;
  }

  if (result.failed > 0) {
    throw new Error(`billing.card-sweep: ${result.failed} preapproval(s) com erro`);
  }
  return result;
}

async function sweepOne(
  row: ListedRow,
  platform: PlatformMp,
  clock: () => Date,
  since: Date,
  result: CardSweepResult,
): Promise<void> {
  const tenantId = row.tenant_id;
  const deps = { now: clock, platform };
  const synced = await syncCardSubscription(tenantId, row.preapproval_id, deps);
  result.synced += 1;

  const state = await withTenant(tenantId, async (tx) => {
    const card = await tx.cardPreapproval.findFirst({
      where: { id: row.id, tenantId },
      select: { status: true, startDate: true, createdAt: true },
    });
    if (!card) return null;
    const tenant = await tx.$queryRaw<{ trial_ends_at: Date }[]>`
      select trial_ends_at from tenant where id = ${tenantId}::uuid`;
    const subscription = await tx.subscription.findUnique({
      where: { tenantId },
      select: { currentPeriodEnd: true },
    });
    const paidUntil = paidUntilFrom({
      trialEndsAt: tenant[0]!.trial_ends_at,
      currentPeriodEnd: subscription?.currentPeriodEnd ?? null,
    });
    return { ...card, paidUntil };
  });
  if (!state) return;

  if (state.status === 'PENDING') {
    const now = clock();
    const expired = state.createdAt.getTime() < now.getTime() - PENDING_MAX_AGE_MS;
    const baseChanged = pendingBaseChanged(state, state.paidUntil);
    if (!expired && !baseChanged) return;
    let reason: CancelReason = expired ? 'expired' : 'base_changed';
    const notFound = expired ? 'expired_not_found' : 'base_changed_not_found';
    // Reconsulta logo antes de cancelar: o Dono pode ter concluído o checkout depois do sync. Só
    // um `pending` no MP é cancelado; senão o sync grava o estado novo (e, se o vencimento mudou,
    // o alerta `double_charge_possible`).
    let remote: Preapproval | null = null;
    try {
      remote = await platform.client.getPreapproval(platform.accessToken, row.preapproval_id);
    } catch (error) {
      if (!(error instanceof MpError && error.code === 'NOT_FOUND')) throw error;
      reason = notFound;
    }
    if (remote && remote.status !== 'pending') {
      await syncCardSubscription(tenantId, row.preapproval_id, deps);
      return;
    }
    if (remote) {
      try {
        await platform.client.updatePreapproval(platform.accessToken, row.preapproval_id, {
          status: 'cancelled',
        });
      } catch (error) {
        if (!(error instanceof MpError && error.code === 'NOT_FOUND')) throw error;
        reason = notFound;
      }
    }
    if (await closePending(tenantId, row.id, reason, now)) result.cancelled += 1;
    return;
  }

  // Sem resposta do MP sobre o preapproval (NOT_FOUND ou de outro hotel): nada a procurar.
  if (synced === 'IGNORED') return;
  const charges = await platform.client.searchAuthorizedPayments(
    platform.accessToken,
    row.preapproval_id,
  );
  const recent = charges.filter((c) => !c.debitDate || c.debitDate.getTime() > since.getTime());
  if (recent.length === 0) return;
  const known = await withTenant(tenantId, (tx) =>
    tx.subscriptionPayment.findMany({
      where: { tenantId, providerAuthorizedPaymentId: { in: recent.map((c) => c.id) } },
      select: { providerAuthorizedPaymentId: true },
    }),
  );
  const done = new Set(known.map((k) => k.providerAuthorizedPaymentId));
  for (const c of recent) {
    if (done.has(c.id)) continue;
    if ((await syncAuthorizedPayment(tenantId, c.id, deps)) === 'APPROVED') result.credited += 1;
  }
}

/** Fecha o `PENDING` no banco, se ainda estiver assim, e audita o motivo. */
async function closePending(
  tenantId: string,
  cardId: string,
  reason: CancelReason,
  now: Date,
): Promise<boolean> {
  return withTenant(tenantId, async (tx) => {
    const { count } = await tx.cardPreapproval.updateMany({
      where: { id: cardId, tenantId, status: 'PENDING' },
      data: { status: 'CANCELLED', cancelledAt: now, initPoint: null },
    });
    if (count === 0) return false;
    await recordAudit(tx, {
      actorUserId: null,
      action: 'subscription.card_cancelled',
      entity: 'card_preapproval',
      entityId: cardId,
      metadata: { by: 'sweep', reason },
    });
    return true;
  });
}
