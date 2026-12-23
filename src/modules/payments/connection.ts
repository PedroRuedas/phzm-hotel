/**
 * Conexão da conta do Mercado Pago do hotel: OAuth com PKCE, conta de teste (fora de
 * produção), desconexão e a visão da tela "Pagamentos". Só o dono (`payments.connect`)
 * conecta ou desconecta; dono e gerente (`settings.manage`) veem o status.
 *
 * Nenhuma chamada HTTP ao MP acontece dentro de transação: troca/consulta antes, gravação
 * depois. Tokens são cifrados (AES-256-GCM) e nunca vão para log, audit ou cliente.
 */
import { createHash, randomBytes } from 'node:crypto';

import { getEnv } from '@/env';
import { recordAudit } from '@/modules/audit/audit';
import { isPanelLocked } from '@/modules/billing/gates';
import { can, ROLES, type Role } from '@/server/auth/permissions';
import { requireMembership } from '@/server/auth/session';
import { db } from '@/server/db/client';
import { withTenant } from '@/server/db/tenant';
import { openSecret, sealSecret } from '@/server/security/secrets';

import { sealedTokens, type MpAccessDeps } from './mp-access';
import { getMpClient, getProcessFakeMp } from './mp/get-client';
import { cancelOpenPix } from './open-pix';

export { getMpAccess, markNeedsReconnect, refreshExpiringTokens } from './mp-access';

const AUTHORIZE_URL = 'https://auth.mercadopago.com/authorization';
const STATE_TTL_MS = 10 * 60 * 1000;
const TEST_ACCOUNT_TTL_MS = 180 * 24 * 60 * 60 * 1000;

export type ConnectDeps = MpAccessDeps;

export class MpNotConfiguredError extends Error {
  constructor() {
    super('O Mercado Pago não está configurado neste servidor.');
    this.name = 'MpNotConfiguredError';
  }
}

export class TestAccountUnavailableError extends Error {
  constructor() {
    super('A conta de teste do Mercado Pago só existe fora de produção.');
    this.name = 'TestAccountUnavailableError';
  }
}

/**
 * Falha do retorno do OAuth. `tenantSlug` é `null` quando o `state` não vale (não se sabe o
 * hotel); senão, o callback volta para a tela de Pagamentos dele com o motivo.
 */
export type ConnectErrorReason = 'state' | 'session' | 'denied' | 'forbidden' | 'suspended' | 'mp';

export class ConnectError extends Error {
  constructor(
    readonly reason: ConnectErrorReason,
    readonly tenantSlug: string | null,
  ) {
    super(`Conexão com o Mercado Pago recusada: ${reason}`);
    this.name = 'ConnectError';
  }
}

function base64url(buf: Buffer): string {
  return buf.toString('base64url');
}

function appUrl(): string {
  return getEnv().APP_URL.replace(/\/+$/, '');
}

export function callbackUrl(): string {
  return `${appUrl()}/api/mp/callback`;
}

/** Credenciais reais do app OAuth, ou o MP falso do processo (dev/E2E). */
export function mpConfigured(): boolean {
  return Boolean(getEnv().MP_CLIENT_ID) || getProcessFakeMp() !== null;
}

function testAccountToken(): string | null {
  if (process.env.NODE_ENV === 'production') return null;
  return process.env.MP_TEST_ACCESS_TOKEN?.trim() || null;
}

/**
 * Cria o `state` (32 bytes, uso único, 10 minutos) com o verificador PKCE cifrado e devolve o
 * link de autorização do MP. Com o MP falso e sem app OAuth (dev/E2E), o link aponta direto
 * para o próprio callback, como se o dono tivesse autorizado.
 */
export async function startConnect(
  headers: Headers,
  slug: string,
  deps: ConnectDeps = {},
): Promise<{ authorizeUrl: string }> {
  const { tenantId, userId } = await requireMembership(headers, slug, 'payments.connect');
  const clientId = getEnv().MP_CLIENT_ID;
  const fakeOnly = !clientId && getProcessFakeMp() !== null;
  if (!clientId && !fakeOnly) throw new MpNotConfiguredError();

  const now = (deps.now ?? (() => new Date()))();
  const state = base64url(randomBytes(32));
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash('sha256').update(verifier).digest());
  const expiresAt = new Date(now.getTime() + STATE_TTL_MS);

  await withTenant(tenantId, async (tx) => {
    // A aplicação não lê o state (só a função do callback); insere sem RETURNING.
    await tx.$executeRaw`
      delete from oauth_state
       where tenant_id = ${tenantId}::uuid
         and (used_at is not null or expires_at <= ${now}::timestamptz)`;
    await tx.$executeRaw`
      insert into oauth_state (state, tenant_id, user_id, code_verifier, expires_at)
      values (${state}, ${tenantId}::uuid, ${userId}, ${sealSecret(verifier)},
              ${expiresAt}::timestamptz)`;
  });

  if (fakeOnly) {
    const url = new URL(callbackUrl());
    url.searchParams.set('code', 'fake-code');
    url.searchParams.set('state', state);
    return { authorizeUrl: url.toString() };
  }
  const params = new URLSearchParams({
    client_id: clientId!,
    response_type: 'code',
    platform_id: 'mp',
    state,
    redirect_uri: callbackUrl(),
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
  return { authorizeUrl: `${AUTHORIZE_URL}?${params.toString()}` };
}

function parseRole(value: string): Role | null {
  return (ROLES as readonly string[]).includes(value) ? (value as Role) : null;
}

/**
 * Retorno do OAuth. Consome o `state` (uso único, no prazo), confere que a sessão do request
 * (se houver) é de quem iniciou e que essa pessoa ainda é dona do hotel, troca o `code` e consulta a conta (fora de transação) e grava a conexão.
 */
export async function completeConnect(
  input: {
    state: string | null;
    code: string | null;
    /**
     * Usuário da sessão do request, se houver. Presente, precisa ser quem iniciou: impede
     * que um link de retorno de outra pessoa ligue a conta dela ao navegador de quem clicou.
     */
    sessionUserId?: string | null;
  },
  deps: ConnectDeps = {},
): Promise<{ tenantSlug: string }> {
  if (!input.state || input.state.length > 128) throw new ConnectError('state', null);
  const rows = await db.$queryRaw<
    { tenant_id: string; user_id: string; code_verifier: string }[]
  >`select tenant_id, user_id, code_verifier from public.consume_oauth_state(${input.state})`;
  const consumed = rows[0];
  if (!consumed) throw new ConnectError('state', null);
  const tenantId = consumed.tenant_id;

  const tenant = await withTenant(tenantId, (tx) =>
    tx.tenant.findFirst({ where: { id: tenantId }, select: { slug: true, status: true } }),
  );
  if (!tenant) throw new ConnectError('state', null);
  const slug = tenant.slug;
  if (input.sessionUserId && input.sessionUserId !== consumed.user_id) {
    throw new ConnectError('session', slug);
  }
  if (!input.code) throw new ConnectError('denied', slug);

  const member = await db.member.findFirst({
    where: { organizationId: tenantId, userId: consumed.user_id },
    select: { role: true },
  });
  const role = member ? parseRole(member.role) : null;
  if (!role || !can(role, 'payments.connect')) throw new ConnectError('forbidden', slug);
  if (isPanelLocked(tenant.status)) throw new ConnectError('suspended', slug);

  const now = (deps.now ?? (() => new Date()))();
  const mp = deps.mp ?? getMpClient();
  let tokens;
  let account;
  try {
    tokens = await mp.exchangeCode({
      code: input.code,
      codeVerifier: openSecret(consumed.code_verifier),
      redirectUri: callbackUrl(),
    });
    account = await mp.me(tokens.accessToken);
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'payments.connect_failed',
        tenantId,
        error: error instanceof Error ? error.name : 'unknown',
      }),
    );
    throw new ConnectError('mp', slug);
  }

  const data = {
    mpUserId: account.userId,
    nickname: account.nickname,
    publicKey: tokens.publicKey,
    liveMode: tokens.liveMode,
    ...sealedTokens(tokens),
    expiresAt: new Date(now.getTime() + tokens.expiresInSeconds * 1000),
    status: 'CONNECTED' as const,
    connectedByUserId: consumed.user_id,
    connectedAt: now,
    lastError: null,
  };
  await withTenant(tenantId, async (tx) => {
    // O hotel pode ter sido suspenso enquanto o MP respondia.
    const current = await tx.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { status: true },
    });
    if (isPanelLocked(current.status)) throw new ConnectError('suspended', slug);
    await tx.mpConnection.upsert({
      where: { tenantId },
      create: { tenantId, ...data },
      update: data,
    });
    await recordAudit(tx, {
      actorUserId: consumed.user_id,
      action: 'payments.connected',
      entity: 'mp_connection',
      entityId: tenantId,
      metadata: { mpUserId: account.userId, liveMode: tokens.liveMode },
    });
  });
  return { tenantSlug: slug };
}

/**
 * Conecta a conta de vendedor de teste (`MP_TEST_ACCESS_TOKEN`), sem OAuth. Só fora de
 * produção. O token de teste não renova: vale 180 dias.
 */
export async function connectTestAccount(
  headers: Headers,
  slug: string,
  deps: ConnectDeps = {},
): Promise<void> {
  const { tenantId, userId } = await requireMembership(headers, slug, 'payments.connect');
  const token = testAccountToken();
  if (!token) throw new TestAccountUnavailableError();

  const now = (deps.now ?? (() => new Date()))();
  const account = await (deps.mp ?? getMpClient()).me(token);
  const data = {
    mpUserId: account.userId,
    nickname: account.nickname,
    publicKey: null,
    liveMode: false,
    ...sealedTokens({ accessToken: token, refreshToken: null }),
    expiresAt: new Date(now.getTime() + TEST_ACCOUNT_TTL_MS),
    status: 'CONNECTED' as const,
    connectedByUserId: userId,
    connectedAt: now,
    lastError: null,
  };
  await withTenant(tenantId, async (tx) => {
    await tx.mpConnection.upsert({
      where: { tenantId },
      create: { tenantId, ...data },
      update: data,
    });
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'payments.connected',
      entity: 'mp_connection',
      entityId: tenantId,
      metadata: { mpUserId: account.userId, liveMode: false, testAccount: true },
    });
  });
}

/**
 * Desconecta: marca `DISCONNECTED` e apaga os tokens (numa transação, sem HTTP), depois
 * cancela no MP os Pix abertos com o token que acabou de sair do banco (melhor esforço) e os
 * encerra como `EXPIRED`. Desconectar primeiro impede um Pix novo no meio do caminho.
 */
export async function disconnect(
  headers: Headers,
  slug: string,
  deps: ConnectDeps = {},
): Promise<{ expired: number; kept: number }> {
  const { tenantId, userId } = await requireMembership(headers, slug, 'payments.connect');

  const accessToken = await withTenant(tenantId, async (tx) => {
    const rows = await tx.$queryRaw<{ access_token_enc: string; status: string }[]>`
      select access_token_enc, status::text as status from mp_connection
       where tenant_id = ${tenantId}::uuid
         for update`;
    const row = rows[0];
    if (!row || row.status === 'DISCONNECTED') return null;
    await tx.mpConnection.update({
      where: { tenantId },
      data: { status: 'DISCONNECTED', accessTokenEnc: '', refreshTokenEnc: null, lastError: null },
    });
    return row.access_token_enc ? openSecret(row.access_token_enc) : null;
  });

  const result = await cancelOpenPix(
    tenantId,
    { accessToken, reason: 'disconnected', actorUserId: userId },
    { mp: deps.mp },
  );

  await withTenant(tenantId, (tx) =>
    recordAudit(tx, {
      actorUserId: userId,
      action: 'payments.disconnected',
      entity: 'mp_connection',
      entityId: tenantId,
      metadata: { expiredPayments: result.expired, keptPayments: result.kept },
    }),
  );
  return result;
}

export type ConnectionStatusView = 'NONE' | 'CONNECTED' | 'NEEDS_RECONNECT' | 'DISCONNECTED';

export interface ConnectionView {
  status: ConnectionStatusView;
  nickname: string | null;
  mpUserId: string | null;
  liveMode: boolean;
  expiresAt: Date | null;
  /** O usuário pode conectar e desconectar (dono). */
  canManage: boolean;
  /** Há como iniciar o OAuth neste servidor (app configurado ou MP falso). */
  connectAvailable: boolean;
  /** Botão "Usar conta de teste": dono, fora de produção, com `MP_TEST_ACCESS_TOKEN`. */
  testAccountAvailable: boolean;
}

/** Status da conexão para a tela de Pagamentos (dono e gerente). Nunca os tokens. */
export async function getConnectionView(headers: Headers, slug: string): Promise<ConnectionView> {
  // Leitura: o painel suspenso fica só para consulta (D4).
  const { tenantId, role } = await requireMembership(headers, slug, 'settings.manage', {
    allowWhenSuspended: true,
  });
  const row = await withTenant(tenantId, (tx) =>
    tx.mpConnection.findFirst({
      where: { tenantId },
      select: { status: true, nickname: true, mpUserId: true, liveMode: true, expiresAt: true },
    }),
  );
  const canManage = can(role, 'payments.connect');
  const connected = row && row.status !== 'DISCONNECTED';
  return {
    status: row?.status ?? 'NONE',
    nickname: connected ? row.nickname : null,
    mpUserId: connected ? row.mpUserId : null,
    liveMode: row?.liveMode ?? false,
    expiresAt: connected ? row.expiresAt : null,
    canManage,
    connectAvailable: canManage && mpConfigured(),
    testAccountAvailable: canManage && testAccountToken() !== null,
  };
}
