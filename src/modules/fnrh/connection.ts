/**
 * Conexão do hotel com a FNRH Digital (spec Fase 5B §5.3.1): conectar com o usuário e a chave
 * da API e o CPF de quem responde pela ficha, testar, ligar ou desligar o envio automático,
 * desconectar e a visão da tela Configurações → Ficha do governo. Dono e gerente
 * (`settings.manage`); vale também com o hotel suspenso (a FNRH é obrigação legal).
 *
 * Nenhuma chamada ao governo acontece dentro de transação: testa antes, grava depois. Usuário,
 * chave e CPF são selados (`sealBound`, finalidade `credentials`, AAD `<tenantId>`) e nunca vão
 * para log, audit ou a tela; o audit leva `{}`.
 */
import { z } from 'zod';

import { recordAudit } from '@/modules/audit/audit';
import { lockReservation } from '@/modules/reservations/shared';
import { isValidCnpj, isValidCpf, normalizeCpf } from '@/modules/payments/cpf';
import { requireMembership } from '@/server/auth/session';
import { withTenant, type TenantTx } from '@/server/db/tenant';
import { openBound, sealBound, SecretError } from '@/server/security/secrets';

import { markFnrhNeedsReconnect, openFnrhCredential } from './access';
import { FnrhError, type FnrhClient, type FnrhCredential } from './api/client';
import { fnrhEnvironment, getFnrhClient } from './api/get-client';
import { reconcileFnrh } from './enqueue';

export { getFnrhAccess, markFnrhNeedsReconnect } from './access';

/** Os três selos de `fnrh_connection` usam a chave `credentials` com o AAD `<tenantId>`. */
const PURPOSE = 'credentials';

export type FnrhConnectReason = 'rejected' | 'unavailable' | 'not_configured' | 'not_connected';

const CONNECT_MESSAGES: Record<FnrhConnectReason, string> = {
  rejected: 'Usuário ou chave recusados pelo governo.',
  unavailable: 'O sistema do governo não respondeu agora. Tente de novo em instantes.',
  not_configured: 'Envio ao governo não disponível neste servidor.',
  not_connected: 'Conecte a ficha do governo antes.',
};

/** Falha que a tela mostra como está (a mensagem é a cópia final em pt-BR). */
export class FnrhConnectError extends Error {
  readonly reason: FnrhConnectReason;

  constructor(reason: FnrhConnectReason) {
    super(CONNECT_MESSAGES[reason]);
    this.name = 'FnrhConnectError';
    this.reason = reason;
  }
}

export type FnrhConnectionDeps = { client?: FnrhClient | null; now?: () => Date };

const CPF_MESSAGE = 'CPF inválido. Confira os 11 números.';
const CNPJ_MESSAGE = 'CNPJ inválido. Confira os 14 números.';

/** Opcional: `undefined` mantém o que está gravado; vazio ou `null` apaga. */
const optionalId = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((v) => (v === undefined ? undefined : v || null));

export const connectFnrhInput = z.object({
  user: z.string().trim().min(1).max(200),
  key: z.string().trim().min(1).max(500),
  requesterCpf: z
    .string()
    .trim()
    .refine((v) => isValidCpf(v), CPF_MESSAGE)
    .transform(normalizeCpf),
  cnpj: optionalId(18)
    .refine((v) => v == null || isValidCnpj(v), CNPJ_MESSAGE)
    .transform((v) => (v == null ? v : v.replace(/\D/g, ''))),
  cadastur: optionalId(40).refine(
    (v) => v == null || /^[\w./-]+$/.test(v),
    'Use só letras, números, ponto, barra e hífen.',
  ),
});

export type ConnectFnrhInput = z.input<typeof connectFnrhInput>;

function clientOf(deps: FnrhConnectionDeps): FnrhClient {
  const client = deps.client === undefined ? getFnrhClient() : deps.client;
  if (!client) throw new FnrhConnectError('not_configured');
  return client;
}

function logFailure(event: string, tenantId: string, code: string): void {
  console.error(JSON.stringify({ event, tenantId, code }));
}

/** Código curto da falha do governo (`FNRH_401`, `FNRH_NETWORK`...), nunca o texto dele. */
function failureCode(err: unknown): string {
  return err instanceof FnrhError ? err.detail.slice(0, 64) : 'FNRH_UNKNOWN';
}

/**
 * Reservas com alguma linha `BLOCKED` (qualquer motivo) ou `PENDING`. Conectar, reconectar e um
 * teste que volta a passar recalculam essas reservas com o `reconcileFnrh`, cada uma travada (a
 * mesma trava do check-in e da ficha), em ordem de id (sem 40P01 entre duas conexões). Qualquer
 * motivo, não só `SEM_CONEXAO`/`CONEXAO_RECUSADA`: uma linha `FICHA_INCOMPLETA` cuja ficha foi
 * completada com a conexão caída (a regra 1 não mexe nela) só volta a andar aqui.
 */
async function reconcileBlockedByConnection(
  tx: TenantTx,
  tenantId: string,
  now: Date,
): Promise<void> {
  const rows = await tx.fnrhSubmission.findMany({
    where: { tenantId, status: { in: ['BLOCKED', 'PENDING'] } },
    select: { reservationId: true },
    distinct: ['reservationId'],
    orderBy: { reservationId: 'asc' },
  });
  for (const row of rows) {
    await lockReservation(tx, tenantId, row.reservationId);
    await reconcileFnrh(tx, tenantId, row.reservationId, { now });
  }
}

/**
 * Testa a credencial no governo (fora de transação) e grava os selos novos, sobrescrevendo os
 * antigos. 401 → "Usuário ou chave recusados pelo governo." e nada é gravado.
 */
export async function connectFnrh(
  headers: Headers,
  slug: string,
  input: ConnectFnrhInput,
  deps: FnrhConnectionDeps = {},
): Promise<void> {
  const { tenantId, userId } = await requireMembership(headers, slug, 'settings.manage', {
    allowWhenSuspended: true,
  });
  const data = connectFnrhInput.parse(input);
  const client = clientOf(deps);
  const cred: FnrhCredential = { user: data.user, key: data.key, requesterCpf: data.requesterCpf };

  try {
    await client.testAccess(cred);
  } catch (err) {
    const code = failureCode(err);
    logFailure('fnrh.connect_failed', tenantId, code);
    if (err instanceof FnrhError && err.code === 'UNAUTHORIZED') {
      throw new FnrhConnectError('rejected');
    }
    throw new FnrhConnectError('unavailable');
  }

  const now = (deps.now ?? (() => new Date()))();
  const sealed = {
    userEnc: sealBound(cred.user, PURPOSE, tenantId),
    keyEnc: sealBound(cred.key, PURPOSE, tenantId),
    requesterCpfEnc: sealBound(cred.requesterCpf, PURPOSE, tenantId),
    requesterCpfLast4: cred.requesterCpf.slice(-4),
    status: 'CONNECTED' as const,
    lastError: null,
    lastCheckedAt: now,
    connectedByUserId: userId,
    connectedAt: now,
  };
  await withTenant(tenantId, async (tx) => {
    await tx.fnrhConnection.upsert({
      where: { tenantId },
      create: { tenantId, ...sealed },
      update: sealed,
    });
    const tenantPatch = {
      ...(data.cnpj !== undefined ? { cnpj: data.cnpj } : {}),
      ...(data.cadastur !== undefined ? { cadastur: data.cadastur } : {}),
    };
    if (Object.keys(tenantPatch).length > 0) {
      await tx.tenant.update({ where: { id: tenantId }, data: tenantPatch });
    }
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'fnrh.connected',
      entity: 'fnrh_connection',
      entityId: tenantId,
      metadata: {},
    });
    await reconcileBlockedByConnection(tx, tenantId, now);
  });
}

/**
 * "Testar conexão": chama o governo com a credencial gravada e anota `last_checked_at` e
 * `last_error`. Passou: a conexão fica `CONNECTED` (mesmo vindo de `NEEDS_RECONNECT`). 401: a
 * conexão passa a `NEEDS_RECONNECT` e as linhas `PENDING` param (`markFnrhNeedsReconnect`).
 * Falhou: lança `FnrhConnectError` depois de gravar.
 */
export async function testFnrhConnection(
  headers: Headers,
  slug: string,
  deps: FnrhConnectionDeps = {},
): Promise<void> {
  const { tenantId, userId } = await requireMembership(headers, slug, 'settings.manage', {
    allowWhenSuspended: true,
  });
  const client = clientOf(deps);
  const row = await withTenant(tenantId, (tx) =>
    tx.fnrhConnection.findFirst({
      where: { tenantId },
      select: { userEnc: true, keyEnc: true, requesterCpfEnc: true },
    }),
  );
  if (!row) throw new FnrhConnectError('not_connected');

  const now = (deps.now ?? (() => new Date()))();
  let cred: FnrhCredential;
  try {
    cred = openFnrhCredential(row, tenantId);
  } catch (err) {
    if (!(err instanceof SecretError)) throw err;
    await markFnrhNeedsReconnect(tenantId, 'SELO_INVALIDO');
    throw new FnrhConnectError('rejected');
  }

  let code: string | null = null;
  let rejected = false;
  try {
    await client.testAccess(cred);
  } catch (err) {
    code = failureCode(err);
    rejected = err instanceof FnrhError && err.code === 'UNAUTHORIZED';
    logFailure('fnrh.test_failed', tenantId, code);
  }

  if (rejected) await markFnrhNeedsReconnect(tenantId, code ?? 'FNRH_401', cred);
  await withTenant(tenantId, async (tx) => {
    // Só a linha com os mesmos selos: uma reconexão no meio do teste não é sobrescrita.
    const { count } = await tx.fnrhConnection.updateMany({
      where: { tenantId, ...row },
      data: {
        lastCheckedAt: now,
        lastError: code,
        ...(code === null ? { status: 'CONNECTED' as const } : {}),
      },
    });
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'fnrh.tested',
      entity: 'fnrh_connection',
      entityId: tenantId,
      metadata: code === null ? { ok: true } : { ok: false, code },
    });
    if (count > 0 && code === null) await reconcileBlockedByConnection(tx, tenantId, now);
  });
  if (code !== null) throw new FnrhConnectError(rejected ? 'rejected' : 'unavailable');
}

/**
 * Desconecta: apaga a linha (usuário, chave e CPF saem do banco) e, na mesma transação, passa
 * as linhas `PENDING` do hotel para `BLOCKED`/`SEM_CONEXAO`. Audita sem valores.
 */
export async function disconnectFnrh(headers: Headers, slug: string): Promise<void> {
  const { tenantId, userId } = await requireMembership(headers, slug, 'settings.manage', {
    allowWhenSuspended: true,
  });
  await withTenant(tenantId, async (tx) => {
    const { count } = await tx.fnrhConnection.deleteMany({ where: { tenantId } });
    await tx.fnrhSubmission.updateMany({
      where: { tenantId, status: 'PENDING' },
      data: { status: 'BLOCKED', lastError: 'SEM_CONEXAO' },
    });
    if (count === 0) return;
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'fnrh.disconnected',
      entity: 'fnrh_connection',
      entityId: tenantId,
      metadata: {},
    });
  });
}

/** "Enviar sozinho no check-in". Sem conexão: `FnrhConnectError('not_connected')`. */
export async function setFnrhAutoSubmit(
  headers: Headers,
  slug: string,
  input: { autoSubmit: boolean },
): Promise<void> {
  const { tenantId, userId } = await requireMembership(headers, slug, 'settings.manage', {
    allowWhenSuspended: true,
  });
  const { autoSubmit } = z.object({ autoSubmit: z.boolean() }).parse(input);
  await withTenant(tenantId, async (tx) => {
    const { count } = await tx.fnrhConnection.updateMany({
      where: { tenantId },
      data: { autoSubmit },
    });
    if (count === 0) throw new FnrhConnectError('not_connected');
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'fnrh.auto_submit_changed',
      entity: 'fnrh_connection',
      entityId: tenantId,
      metadata: { autoSubmit },
    });
  });
}

export type FnrhConnectionStatusView = 'NOT_CONNECTED' | 'CONNECTED' | 'NEEDS_RECONNECT';

export interface FnrhConnectionView {
  /** Há FNRH neste servidor (`FNRH_BASE_URL` ou o fake). */
  available: boolean;
  environment: 'homologacao' | 'producao' | 'fake' | null;
  status: FnrhConnectionStatusView;
  /** Usuário da API mascarado (`us•••io`); `null` sem conexão ou com o selo inválido. */
  userMasked: string | null;
  cpfLast4: string | null;
  autoSubmit: boolean;
  lastError: string | null;
  lastCheckedAt: Date | null;
  counters: {
    failed: number;
    blocked: number;
    imported: number;
    unmatched: number;
    ambiguous: number;
  };
  lastImportAt: Date | null;
  cnpj: string | null;
  cadastur: string | null;
}

/** Mostra só as pontas do usuário: o bastante para reconhecer, nunca o valor inteiro. */
export function maskFnrhUser(user: string): string {
  if (user.length < 6) return '•••';
  return `${user.slice(0, 2)}•••${user.slice(-2)}`;
}

/** Estado da conexão para a tela (dono e gerente). Nunca a chave nem o CPF inteiro. */
export async function getFnrhConnectionView(
  headers: Headers,
  slug: string,
): Promise<FnrhConnectionView> {
  const { tenantId } = await requireMembership(headers, slug, 'settings.manage', {
    allowWhenSuspended: true,
  });
  const { row, tenant, failed, blocked } = await withTenant(tenantId, async (tx) => {
    const [row, tenant, failed, blocked] = await Promise.all([
      tx.fnrhConnection.findFirst({
        where: { tenantId },
        select: {
          status: true,
          userEnc: true,
          requesterCpfLast4: true,
          autoSubmit: true,
          lastError: true,
          lastCheckedAt: true,
          lastImportAt: true,
          lastImportImported: true,
          lastImportUnmatched: true,
          lastImportAmbiguous: true,
        },
      }),
      tx.tenant.findFirst({ where: { id: tenantId }, select: { cnpj: true, cadastur: true } }),
      tx.fnrhSubmission.count({ where: { tenantId, status: 'FAILED' } }),
      tx.fnrhSubmission.count({ where: { tenantId, status: 'BLOCKED' } }),
    ]);
    return { row, tenant, failed, blocked };
  });

  let userMasked: string | null = null;
  if (row) {
    try {
      userMasked = maskFnrhUser(openBound(row.userEnc, PURPOSE, tenantId));
    } catch (err) {
      if (!(err instanceof SecretError)) throw err;
    }
  }

  const environment = fnrhEnvironment();
  return {
    available: environment !== null,
    environment,
    status: row?.status ?? 'NOT_CONNECTED',
    userMasked,
    cpfLast4: row?.requesterCpfLast4 ?? null,
    autoSubmit: row?.autoSubmit ?? true,
    lastError: row?.lastError ?? null,
    lastCheckedAt: row?.lastCheckedAt ?? null,
    counters: {
      failed,
      blocked,
      imported: row?.lastImportImported ?? 0,
      unmatched: row?.lastImportUnmatched ?? 0,
      ambiguous: row?.lastImportAmbiguous ?? 0,
    },
    lastImportAt: row?.lastImportAt ?? null,
    cnpj: tenant?.cnpj ?? null,
    cadastur: tenant?.cadastur ?? null,
  };
}
