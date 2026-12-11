/**
 * Acesso do servidor à conta do Mercado Pago de um hotel, sem sessão: o token de acesso
 * aberto para chamar o MP, a marcação de "precisa reconectar" e a renovação diária dos tokens
 * (worker). Fica fora de `connection.ts` para o worker não importar a sessão/auth.
 *
 * Tokens nunca saem daqui para log, audit ou cliente: só o chamador do servidor os recebe.
 */
import { recordAudit } from '@/modules/audit/audit';
import type { OwnerQuery } from '@/server/db/owner';
import { withTenant } from '@/server/db/tenant';
import { openSecret, sealSecret } from '@/server/security/secrets';

import { MpError, type MpClient, type MpTokens } from './mp/client';
import { getMpClient } from './mp/get-client';

export type MpAccessDeps = { now?: () => Date; mp?: MpClient };
type MpAccess = { accessToken: string; mpUserId: string };

/** Renova os tokens que vencem nesta janela (o MP dá 180 dias). */
export const REFRESH_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/** Motivo curto (código, nunca mensagem do MP) gravado em `last_error` e no audit. */
function reasonCode(reason: string): string {
  return reason.slice(0, 64);
}

/**
 * Token de acesso aberto e o id do vendedor, só com a conexão `CONNECTED` e no prazo.
 * Vencido: devolve `null` e a conexão passa a `NEEDS_RECONNECT`.
 */
export async function getMpAccess(
  tenantId: string,
  deps: MpAccessDeps = {},
): Promise<MpAccess | null> {
  const now = (deps.now ?? (() => new Date()))();
  const row = await withTenant(tenantId, (tx) =>
    tx.mpConnection.findFirst({
      where: { tenantId },
      select: { status: true, accessTokenEnc: true, expiresAt: true, mpUserId: true },
    }),
  );
  if (!row || row.status !== 'CONNECTED') return null;
  if (row.expiresAt.getTime() < now.getTime()) {
    await markNeedsReconnect(tenantId, 'expired');
    return null;
  }
  return { accessToken: openSecret(row.accessTokenEnc), mpUserId: row.mpUserId };
}

/**
 * A conta do hotel precisa ser conectada de novo (token recusado, vencido ou renovação
 * negada). Só sai de `CONNECTED`: uma conexão desconectada continua desconectada.
 * Com a credencial usada na chamada, um 401 atrasado não invalida um token renovado.
 */
export async function markNeedsReconnect(
  tenantId: string,
  reason: string,
  rejectedAccess?: MpAccess,
): Promise<void> {
  const code = reasonCode(reason);
  await withTenant(tenantId, async (tx) => {
    const where = { tenantId, status: 'CONNECTED' as const, mpUserId: rejectedAccess?.mpUserId };
    let accessTokenEnc: string | undefined;
    if (rejectedAccess) {
      const current = await tx.mpConnection.findFirst({ where, select: { accessTokenEnc: true } });
      if (!current || openSecret(current.accessTokenEnc) !== rejectedAccess.accessToken) return;
      accessTokenEnc = current.accessTokenEnc;
    }
    const { count } = await tx.mpConnection.updateMany({
      where: { ...where, accessTokenEnc },
      data: { status: 'NEEDS_RECONNECT', lastError: code },
    });
    if (count === 0) return;
    await recordAudit(tx, {
      actorUserId: null,
      action: 'payments.token_refresh_failed',
      entity: 'mp_connection',
      entityId: tenantId,
      metadata: { reason: code },
    });
  });
}

/** Grava tokens novos (conexão, conta de teste ou renovação) já cifrados. */
export function sealedTokens(tokens: Pick<MpTokens, 'accessToken' | 'refreshToken'>): {
  accessTokenEnc: string;
  refreshTokenEnc: string | null;
} {
  return {
    accessTokenEnc: sealSecret(tokens.accessToken),
    refreshTokenEnc: tokens.refreshToken ? sealSecret(tokens.refreshToken) : null,
  };
}

/** Erros que dizem "a autorização não vale mais": o dono precisa reconectar. */
function needsReconnect(error: unknown): boolean {
  return (
    error instanceof MpError && (error.code === 'UNAUTHORIZED' || error.code === 'BAD_REQUEST')
  );
}

async function refreshOne(
  tenantId: string,
  now: Date,
  mp: MpClient,
): Promise<'refreshed' | 'skipped'> {
  const row = await withTenant(tenantId, (tx) =>
    tx.mpConnection.findFirst({
      where: {
        tenantId,
        status: 'CONNECTED',
        refreshTokenEnc: { not: null },
        expiresAt: { lte: new Date(now.getTime() + REFRESH_WINDOW_MS) },
      },
      select: { refreshTokenEnc: true },
    }),
  );
  if (!row?.refreshTokenEnc) return 'skipped';

  // HTTP fora da transação.
  const tokens = await mp.refresh(openSecret(row.refreshTokenEnc));
  const expiresAt = new Date(now.getTime() + tokens.expiresInSeconds * 1000);

  await withTenant(tenantId, async (tx) => {
    // Só a conexão que ainda está de pé: um "desconectar" no meio do caminho vence.
    const { count } = await tx.mpConnection.updateMany({
      where: { tenantId, status: 'CONNECTED' },
      data: {
        ...sealedTokens(tokens),
        expiresAt,
        publicKey: tokens.publicKey,
        lastError: null,
      },
    });
    if (count === 0) return;
    await recordAudit(tx, {
      actorUserId: null,
      action: 'payments.token_refreshed',
      entity: 'mp_connection',
      entityId: tenantId,
      metadata: { expiresAt: expiresAt.toISOString() },
    });
  });
  return 'refreshed';
}

/**
 * Renova os tokens que vencem em até 30 dias, hotel a hotel (job diário do worker). A
 * descoberta é pela tabela `tenant` (a conexão owner só lê ids, e `tenant` tem a policy de
 * leitura do dono); a conexão de cada hotel é lida em `withTenant`. Um hotel com erro não
 * para os outros:
 * - autorização recusada (401, ou 400 `invalid_grant`): `NEEDS_RECONNECT`;
 * - MP fora do ar ou erro inesperado: anota `last_error` e mantém `CONNECTED`; a janela de
 *   30 dias dá outras tentativas, e `getMpAccess` marca a reconexão se o token vencer.
 */
export async function refreshExpiringTokens(
  ownerDb: OwnerQuery,
  deps: MpAccessDeps = {},
): Promise<{ refreshed: number; failed: number }> {
  const now = (deps.now ?? (() => new Date()))();
  const mp = deps.mp ?? getMpClient();
  const { rows } = await ownerDb.query<{ id: string }>('select id from tenant order by id');

  let refreshed = 0;
  let failed = 0;
  for (const { id: tenantId } of rows) {
    try {
      if ((await refreshOne(tenantId, now, mp)) === 'refreshed') refreshed += 1;
    } catch (error) {
      failed += 1;
      const code = error instanceof MpError ? error.code : 'refresh_failed';
      console.error(JSON.stringify({ event: 'payments.token_refresh_failed', tenantId, code }));
      try {
        if (needsReconnect(error)) {
          await markNeedsReconnect(tenantId, code);
        } else {
          await withTenant(tenantId, (tx) =>
            tx.mpConnection.updateMany({
              where: { tenantId, status: 'CONNECTED' },
              data: { lastError: reasonCode(code) },
            }),
          );
        }
      } catch {
        // O registro da falha também falhou (banco): o próximo dia tenta de novo.
      }
    }
  }
  return { refreshed, failed };
}
