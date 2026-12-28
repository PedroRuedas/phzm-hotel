/**
 * Acesso do servidor à conexão FNRH de um hotel, sem sessão (spec Fase 5B §5.3.1): a credencial
 * aberta para o worker chamar o governo e a marcação de "precisa reconectar". Fica fora de
 * `connection.ts` para o worker não importar a sessão/auth (como `payments/mp-access.ts`).
 *
 * Usuário, chave e CPF do solicitante nunca saem daqui para log, audit ou cliente: só o
 * chamador do servidor os recebe.
 */
import { recordAudit } from '@/modules/audit/audit';
import { withTenant } from '@/server/db/tenant';
import { openBound, SecretError } from '@/server/security/secrets';

import type { FnrhCredential } from './api/client';

/** Os três selos de `fnrh_connection` usam a chave `credentials` com o AAD `<tenantId>`. */
const PURPOSE = 'credentials';

export type SealedFnrhCredential = { userEnc: string; keyEnc: string; requesterCpfEnc: string };

/** Abre os três selos da linha. Lança `SecretError` se algum não abrir (chave mestra trocada). */
export function openFnrhCredential(row: SealedFnrhCredential, tenantId: string): FnrhCredential {
  return {
    user: openBound(row.userEnc, PURPOSE, tenantId),
    key: openBound(row.keyEnc, PURPOSE, tenantId),
    requesterCpf: openBound(row.requesterCpfEnc, PURPOSE, tenantId),
  };
}

function sameCredential(a: FnrhCredential, b: FnrhCredential): boolean {
  return a.user === b.user && a.key === b.key && a.requesterCpf === b.requesterCpf;
}

/** Motivo curto (código, nunca resposta do governo) gravado em `last_error` e no audit. */
function reasonCode(reason: string): string {
  return reason.slice(0, 64);
}

/**
 * Credencial aberta e a chave "Enviar sozinho no check-in", só com a conexão `CONNECTED`.
 * Sem conexão ou `NEEDS_RECONNECT`: `null`. Selo que não abre (chave mestra trocada, linha
 * copiada): a conexão passa a `NEEDS_RECONNECT` (`SELO_INVALIDO`) e devolve `null`.
 */
export async function getFnrhAccess(
  tenantId: string,
): Promise<{ cred: FnrhCredential; autoSubmit: boolean } | null> {
  const row = await withTenant(tenantId, (tx) =>
    tx.fnrhConnection.findFirst({
      where: { tenantId },
      select: {
        status: true,
        autoSubmit: true,
        userEnc: true,
        keyEnc: true,
        requesterCpfEnc: true,
      },
    }),
  );
  if (!row || row.status !== 'CONNECTED') return null;
  try {
    return { cred: openFnrhCredential(row, tenantId), autoSubmit: row.autoSubmit };
  } catch (err) {
    if (!(err instanceof SecretError)) throw err;
    await markFnrhNeedsReconnect(tenantId, 'SELO_INVALIDO');
    return null;
  }
}

/**
 * O governo recusou a credencial do hotel (401/403): a conexão passa a `NEEDS_RECONNECT` e as
 * linhas `PENDING` do hotel viram `BLOCKED`/`CONEXAO_RECUSADA` na mesma transação (§5.3.3, voltam
 * a `PENDING` pelo `reconcileFnrh` quando a conexão for refeita). Só sai de `CONNECTED`. Com a
 * credencial usada na chamada (`rejected`), um 401 atrasado não derruba uma credencial trocada
 * nesse meio tempo.
 */
export async function markFnrhNeedsReconnect(
  tenantId: string,
  reason: string,
  rejected?: FnrhCredential,
): Promise<void> {
  const code = reasonCode(reason);
  await withTenant(tenantId, async (tx) => {
    const current = await tx.fnrhConnection.findFirst({
      where: { tenantId, status: 'CONNECTED' },
      select: { userEnc: true, keyEnc: true, requesterCpfEnc: true },
    });
    if (!current) return;
    if (rejected) {
      let stored: FnrhCredential;
      try {
        stored = openFnrhCredential(current, tenantId);
      } catch (err) {
        if (!(err instanceof SecretError)) throw err;
        stored = { user: '', key: '', requesterCpf: '' };
      }
      if (!sameCredential(stored, rejected)) return;
    }
    // Compara os selos lidos: uma reconexão entre a leitura e a escrita não é derrubada.
    const { count } = await tx.fnrhConnection.updateMany({
      where: { tenantId, status: 'CONNECTED', ...current },
      data: { status: 'NEEDS_RECONNECT', lastError: code },
    });
    if (count === 0) return;
    await tx.fnrhSubmission.updateMany({
      where: { tenantId, status: 'PENDING' },
      data: { status: 'BLOCKED', lastError: 'CONEXAO_RECUSADA' },
    });
    await recordAudit(tx, {
      actorUserId: null,
      action: 'fnrh.connection_rejected',
      entity: 'fnrh_connection',
      entityId: tenantId,
      metadata: { reason: code },
    });
  });
}
