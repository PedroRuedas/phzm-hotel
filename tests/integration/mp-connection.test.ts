import { createHash, randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Antes do primeiro `getEnv()`: com MP_CLIENT_ID a chave de cifra é obrigatória.
const KEY = randomBytes(32).toString('base64');
process.env.MP_CLIENT_ID = 'app-teste-123';
process.env.MP_CLIENT_SECRET = 'segredo-do-app';
process.env.PAYMENTS_ENCRYPTION_KEY = KEY;

import { GET as callbackRoute } from '@/app/api/mp/callback/route';
import { GET as connectRoute } from '@/app/api/mp/connect/route';
import {
  completeConnect,
  ConnectError,
  connectTestAccount,
  disconnect,
  getConnectionView,
  startConnect,
  TestAccountUnavailableError,
} from '@/modules/payments/connection';
import {
  getMpAccess,
  markNeedsReconnect,
  refreshExpiringTokens,
} from '@/modules/payments/mp-access';
import { MpError } from '@/modules/payments/mp/client';
import { FakeMp } from '@/modules/payments/mp/fake-client';
import { setMpClientForTests } from '@/modules/payments/mp/get-client';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { ForbiddenError } from '@/server/auth/errors';
import { db } from '@/server/db/client';
import type { OwnerQuery } from '@/server/db/owner';
import { openSecret, sealSecret } from '@/server/security/secrets';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { deleteTenantAsOwner } from '../setup/factories';

const PASSWORD = 'senha-super-segura';
const DAY = 24 * 60 * 60 * 1000;
let owner: pg.Client;
let mp: FakeMp;
const tenants: string[] = [];
const emails: string[] = [];

type Hotel = {
  tenantId: string;
  slug: string;
  ownerId: string;
  ownerHeaders: Headers;
  managerHeaders: Headers;
};

async function hotel(): Promise<Hotel> {
  const suffix = `mpconn-${randomUUID().slice(0, 8)}`;
  const reg = await registerHotel({
    acceptTerms: true,
    ownerName: 'Helena Prado',
    email: `${suffix}@example.com`,
    password: PASSWORD,
    hotelName: `Pousada ${suffix}`,
    slug: suffix,
  });
  tenants.push(reg.tenantId);
  emails.push(`${suffix}@example.com`, `${suffix}-gerente@example.com`);
  const managerEmail = `${suffix}-gerente@example.com`;
  const res = await getAuth().api.signUpEmail({
    body: { name: 'Gerente', email: managerEmail, password: PASSWORD },
  });
  await owner.query(
    `insert into member (id, organization_id, user_id, role, created_at)
     values (gen_random_uuid(), $1, $2, 'manager', now())`,
    [reg.tenantId, res.user.id],
  );
  return {
    tenantId: reg.tenantId,
    slug: reg.slug,
    ownerId: reg.userId,
    ownerHeaders: await signInHeaders(`${suffix}@example.com`, PASSWORD),
    managerHeaders: await signInHeaders(managerEmail, PASSWORD),
  };
}

/** Conexão gravada direto (owner), com tokens conhecidos já cifrados. */
async function seedConnection(
  tenantId: string,
  opts: {
    status?: string;
    accessToken?: string;
    refreshToken?: string | null;
    expiresAt?: Date;
  } = {},
): Promise<void> {
  await owner.query(
    `insert into mp_connection (tenant_id, mp_user_id, nickname, live_mode, access_token_enc,
       refresh_token_enc, expires_at, status, connected_by_user_id, updated_at)
     values ($1, '900100', 'HOTEL_TESTE', false, $2, $3, $4, $5::mp_connection_status, 'u1', now())
     on conflict (tenant_id) do update set access_token_enc = excluded.access_token_enc,
       refresh_token_enc = excluded.refresh_token_enc, expires_at = excluded.expires_at,
       status = excluded.status`,
    [
      tenantId,
      sealSecret(opts.accessToken ?? 'AT-SEMEADO'),
      opts.refreshToken === null ? null : sealSecret(opts.refreshToken ?? 'RT-SEMEADO'),
      opts.expiresAt ?? new Date(Date.now() + 100 * DAY),
      opts.status ?? 'CONNECTED',
    ],
  );
}

async function connection(tenantId: string) {
  const { rows } = await owner.query('select * from mp_connection where tenant_id = $1', [
    tenantId,
  ]);
  return rows[0] as Record<string, unknown> | undefined;
}

async function audits(tenantId: string, action: string) {
  const { rows } = await owner.query<{ metadata: Record<string, unknown>; actor_user_id: string }>(
    'select metadata, actor_user_id from audit_log where tenant_id = $1 and action = $2',
    [tenantId, action],
  );
  return rows;
}

function base64url(buf: Buffer): string {
  return buf.toString('base64url');
}

const ownerDb: OwnerQuery = {
  async query<R extends Record<string, unknown>>(text: string, values: unknown[] = []) {
    const r = await owner.query(text, values);
    return { rows: r.rows as R[] };
  },
};

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

beforeEach(() => {
  mp = new FakeMp();
  setMpClientForTests(mp);
});

afterEach(() => {
  setMpClientForTests(null);
  vi.unstubAllEnvs();
});

afterAll(async () => {
  for (const id of tenants) await deleteTenantAsOwner(owner, id);
  for (const email of emails) await owner.query('delete from "user" where email = $1', [email]);
  await owner.end();
  await db.$disconnect();
});

describe('startConnect + completeConnect (OAuth com PKCE)', () => {
  it('o dono conecta: CONNECTED, tokens cifrados no banco e audit sem token', async () => {
    const h = await hotel();
    const { authorizeUrl } = await startConnect(h.ownerHeaders, h.slug);
    const url = new URL(authorizeUrl);
    expect(`${url.origin}${url.pathname}`).toBe('https://auth.mercadopago.com/authorization');
    expect(url.searchParams.get('client_id')).toBe('app-teste-123');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('platform_id')).toBe('mp');
    expect(url.searchParams.get('redirect_uri')).toBe('http://localhost:3000/api/mp/callback');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    const state = url.searchParams.get('state')!;
    expect(Buffer.from(state, 'base64url')).toHaveLength(32);

    const result = await completeConnect({ state, code: 'codigo-do-mp' });
    expect(result).toEqual({ tenantSlug: h.slug });

    // PKCE: o verificador enviado na troca bate com o desafio do link.
    const [exchange] = mp.callsTo('exchangeCode');
    const sent = exchange!.args[0] as { code: string; codeVerifier: string; redirectUri: string };
    expect(sent.code).toBe('codigo-do-mp');
    expect(sent.redirectUri).toBe('http://localhost:3000/api/mp/callback');
    expect(base64url(createHash('sha256').update(sent.codeVerifier).digest())).toBe(
      url.searchParams.get('code_challenge'),
    );

    const row = await connection(h.tenantId);
    expect(row).toMatchObject({
      status: 'CONNECTED',
      mp_user_id: '900100',
      nickname: 'HOTEL_TESTE',
      live_mode: false,
      connected_by_user_id: h.ownerId,
    });
    // Nada em claro: nem o token de acesso nem o de renovação aparecem na linha crua.
    expect(JSON.stringify(row)).not.toMatch(/FAKE-AT|FAKE-RT/);
    expect(openSecret(row!.access_token_enc as string)).toMatch(/^FAKE-AT-/);
    expect(openSecret(row!.refresh_token_enc as string)).toMatch(/^FAKE-RT-/);
    // O verificador PKCE também fica cifrado no state.
    const { rows: states } = await owner.query(
      'select code_verifier, used_at from oauth_state where tenant_id = $1',
      [h.tenantId],
    );
    expect(states[0]!.code_verifier).not.toBe(sent.codeVerifier);
    expect(states[0]!.used_at).not.toBeNull();

    const audit = await audits(h.tenantId, 'payments.connected');
    expect(audit).toHaveLength(1);
    expect(audit[0]!.metadata).toEqual({ mpUserId: '900100', liveMode: false });
    expect(audit[0]!.actor_user_id).toBe(h.ownerId);
    expect(JSON.stringify(audit)).not.toMatch(/FAKE-/);
  });

  it('hotel suspenso depois do início do OAuth não troca o código nem grava a conexão', async () => {
    const h = await hotel();
    const state = new URL(
      (await startConnect(h.ownerHeaders, h.slug)).authorizeUrl,
    ).searchParams.get('state')!;
    await owner.query("update tenant set status = 'SUSPENDED' where id = $1", [h.tenantId]);
    await expect(completeConnect({ state, code: 'c' })).rejects.toMatchObject({
      name: 'ConnectError',
      reason: 'suspended',
      tenantSlug: h.slug,
    });
    expect(mp.callsTo('exchangeCode')).toHaveLength(0);
    expect(await connection(h.tenantId)).toBeUndefined();
    expect(await audits(h.tenantId, 'payments.connected')).toHaveLength(0);
  });

  it('o mesmo state usado duas vezes é recusado', async () => {
    const h = await hotel();
    const state = new URL(
      (await startConnect(h.ownerHeaders, h.slug)).authorizeUrl,
    ).searchParams.get('state')!;
    await completeConnect({ state, code: 'c1' });
    await expect(completeConnect({ state, code: 'c2' })).rejects.toMatchObject({
      name: 'ConnectError',
      reason: 'state',
      tenantSlug: null,
    });
    expect(mp.callsTo('exchangeCode')).toHaveLength(1);
  });

  it('um state expirado é recusado e o MP não é chamado', async () => {
    const h = await hotel();
    const state = new URL(
      (await startConnect(h.ownerHeaders, h.slug)).authorizeUrl,
    ).searchParams.get('state')!;
    await owner.query(
      `update oauth_state set expires_at = now() - interval '1 second' where tenant_id = $1`,
      [h.tenantId],
    );
    await expect(completeConnect({ state, code: 'c' })).rejects.toMatchObject({ reason: 'state' });
    expect(mp.calls).toHaveLength(0);
    expect(await connection(h.tenantId)).toBeUndefined();
  });

  it('state de quem deixou de ser dono (rebaixado a gerente) é recusado', async () => {
    const h = await hotel();
    const state = new URL(
      (await startConnect(h.ownerHeaders, h.slug)).authorizeUrl,
    ).searchParams.get('state')!;
    await owner.query(
      `update member set role = 'manager' where organization_id = $1 and user_id = $2`,
      [h.tenantId, h.ownerId],
    );
    const error = await completeConnect({ state, code: 'c' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConnectError);
    expect(error).toMatchObject({ reason: 'forbidden', tenantSlug: h.slug });
    expect(mp.calls).toHaveLength(0);
    expect(await connection(h.tenantId)).toBeUndefined();
  });

  it('o dono recusou no MP (sem code): erro "denied" com o hotel, sem chamar o MP', async () => {
    const h = await hotel();
    const state = new URL(
      (await startConnect(h.ownerHeaders, h.slug)).authorizeUrl,
    ).searchParams.get('state')!;
    await expect(completeConnect({ state, code: null })).rejects.toMatchObject({
      reason: 'denied',
      tenantSlug: h.slug,
    });
    expect(mp.calls).toHaveLength(0);
  });

  it('falha do MP na troca vira erro "mp" com o hotel', async () => {
    const h = await hotel();
    const state = new URL(
      (await startConnect(h.ownerHeaders, h.slug)).authorizeUrl,
    ).searchParams.get('state')!;
    mp.failNext('BAD_REQUEST');
    await expect(completeConnect({ state, code: 'c' })).rejects.toMatchObject({
      reason: 'mp',
      tenantSlug: h.slug,
    });
    expect(await connection(h.tenantId)).toBeUndefined();
  });

  it('o gerente não inicia a conexão (ForbiddenError) e nenhum state é criado', async () => {
    const h = await hotel();
    await expect(startConnect(h.managerHeaders, h.slug)).rejects.toBeInstanceOf(ForbiddenError);
    const { rowCount } = await owner.query('select 1 from oauth_state where tenant_id = $1', [
      h.tenantId,
    ]);
    expect(rowCount).toBe(0);
  });

  it('cada início apaga os states usados ou vencidos do hotel', async () => {
    const h = await hotel();
    const first = new URL(
      (await startConnect(h.ownerHeaders, h.slug)).authorizeUrl,
    ).searchParams.get('state')!;
    await completeConnect({ state: first, code: 'c' });
    await startConnect(h.ownerHeaders, h.slug);
    const { rows } = await owner.query<{ state: string }>(
      'select state from oauth_state where tenant_id = $1',
      [h.tenantId],
    );
    expect(rows.map((r) => r.state)).not.toContain(first);
    expect(rows).toHaveLength(1);
  });
});

describe('getMpAccess e markNeedsReconnect', () => {
  it('DISCONNECTED → null', async () => {
    const h = await hotel();
    await seedConnection(h.tenantId, { status: 'DISCONNECTED' });
    expect(await getMpAccess(h.tenantId)).toBeNull();
  });

  it('sem conexão → null', async () => {
    const h = await hotel();
    expect(await getMpAccess(h.tenantId)).toBeNull();
  });

  it('CONNECTED e no prazo → token aberto e id do vendedor', async () => {
    const h = await hotel();
    await seedConnection(h.tenantId, { accessToken: 'AT-VALIDO' });
    expect(await getMpAccess(h.tenantId)).toEqual({ accessToken: 'AT-VALIDO', mpUserId: '900100' });
  });

  it('vencido → null e a conexão vira NEEDS_RECONNECT, com audit', async () => {
    const h = await hotel();
    const now = new Date('2031-01-10T12:00:00Z');
    await seedConnection(h.tenantId, { expiresAt: new Date('2031-01-10T11:59:59Z') });
    expect(await getMpAccess(h.tenantId, { now: () => now })).toBeNull();
    expect(await connection(h.tenantId)).toMatchObject({ status: 'NEEDS_RECONNECT' });
    expect(await audits(h.tenantId, 'payments.token_refresh_failed')).toHaveLength(1);
  });

  it('markNeedsReconnect não ressuscita uma conexão desconectada', async () => {
    const h = await hotel();
    await seedConnection(h.tenantId, { status: 'DISCONNECTED' });
    await markNeedsReconnect(h.tenantId, 'UNAUTHORIZED');
    expect(await connection(h.tenantId)).toMatchObject({ status: 'DISCONNECTED' });
    expect(await audits(h.tenantId, 'payments.token_refresh_failed')).toHaveLength(0);
  });
});

/** Reserva PENDING com um pagamento Pix MP pendente (criado no FakeMp quando `atMp`). */
async function openPix(
  tenantId: string,
  atMp: boolean,
): Promise<{ paymentId: string; mpId: string | null }> {
  const guest = randomUUID();
  await owner.query(`insert into guest (id, tenant_id, name) values ($1, $2, 'Hóspede')`, [
    guest,
    tenantId,
  ]);
  const reservation = randomUUID();
  await owner.query(
    `insert into reservation (id, tenant_id, code, guest_id, channel, status, total, deposit_amount, policy_snapshot)
     values ($1, $2, $3, $4, 'DIRECT', 'PENDING', 10000, 3000, '{}'::jsonb)`,
    [reservation, tenantId, randomUUID().slice(0, 6).toUpperCase(), guest],
  );
  const paymentId = randomUUID();
  let mpId: string | null = null;
  if (atMp) {
    const created = await mp.createPix('AT-SEMEADO', {
      idempotencyKey: paymentId,
      amountCents: 3000,
      description: 'Sinal',
      expiresAt: new Date(Date.now() + 35 * 60_000),
      externalReference: paymentId,
      notificationUrl: null,
      payer: {
        email: 'h@example.com',
        firstName: 'H',
        lastName: 'S',
        documentType: 'CPF',
        document: '52998224725',
      },
    });
    mpId = created.id;
  }
  await owner.query(
    `insert into payment (id, tenant_id, reservation_id, kind, method, amount, status, provider_payment_id)
     values ($1, $2, $3, 'DEPOSIT', 'PIX_MP', 3000, 'PENDING', $4)`,
    [paymentId, tenantId, reservation, mpId],
  );
  return { paymentId, mpId };
}

async function paymentStatus(id: string): Promise<string> {
  const { rows } = await owner.query<{ status: string }>(
    'select status from payment where id = $1',
    [id],
  );
  return rows[0]!.status;
}

describe('disconnect', () => {
  it('cancela os Pix abertos no MP, marca EXPIRED, desconecta e apaga os tokens', async () => {
    const h = await hotel();
    await seedConnection(h.tenantId, { accessToken: 'AT-SEMEADO' });
    const a = await openPix(h.tenantId, true);
    const b = await openPix(h.tenantId, false); // a criação no MP falhou: só expira local
    const paid = await openPix(h.tenantId, true);
    mp.approve(paid.mpId!); // aprovado no MP antes do sync: não pode virar EXPIRED
    mp.calls.length = 0;

    const result = await disconnect(h.ownerHeaders, h.slug);
    expect(result).toEqual({ expired: 2, kept: 1 });

    expect(mp.callsTo('cancelPayment').map((c) => [c.accessToken, c.args[0]])).toEqual(
      expect.arrayContaining([
        ['AT-SEMEADO', a.mpId],
        ['AT-SEMEADO', paid.mpId],
      ]),
    );
    expect(mp.payments.get(a.mpId!)!.status).toBe('cancelled');
    expect(await paymentStatus(a.paymentId)).toBe('EXPIRED');
    expect(await paymentStatus(b.paymentId)).toBe('EXPIRED');
    expect(await paymentStatus(paid.paymentId)).toBe('PENDING');

    const row = await connection(h.tenantId);
    expect(row).toMatchObject({
      status: 'DISCONNECTED',
      access_token_enc: '',
      refresh_token_enc: null,
    });
    const audit = await audits(h.tenantId, 'payments.disconnected');
    expect(audit).toHaveLength(1);
    expect(audit[0]!.metadata).toMatchObject({ expiredPayments: 2, keptPayments: 1 });
    expect(await getMpAccess(h.tenantId)).toBeNull();
  });

  it('o MP fora do ar não impede desconectar (cancelamento é melhor esforço)', async () => {
    const h = await hotel();
    await seedConnection(h.tenantId, { accessToken: 'AT-SEMEADO' });
    const a = await openPix(h.tenantId, true);
    mp.failNext('UNAVAILABLE');
    mp.failNext('UNAVAILABLE');
    await disconnect(h.ownerHeaders, h.slug);
    expect(await paymentStatus(a.paymentId)).toBe('EXPIRED');
    expect(await connection(h.tenantId)).toMatchObject({ status: 'DISCONNECTED' });
  });

  it('o gerente não desconecta', async () => {
    const h = await hotel();
    await seedConnection(h.tenantId);
    await expect(disconnect(h.managerHeaders, h.slug)).rejects.toBeInstanceOf(ForbiddenError);
    expect(await connection(h.tenantId)).toMatchObject({ status: 'CONNECTED' });
  });
});

describe('refreshExpiringTokens', () => {
  /** Falha a renovação só para um refresh token. */
  class PickyMp extends FakeMp {
    constructor(private readonly bad: string) {
      super();
    }
    override async refresh(refreshToken: string) {
      if (refreshToken === this.bad) {
        this.calls.push({ method: 'refresh', accessToken: null, args: [refreshToken] });
        throw new MpError('BAD_REQUEST', 400, 'invalid_grant');
      }
      return super.refresh(refreshToken);
    }
  }

  it('renova o que vence em 30 dias; a falha de um hotel marca só ele', async () => {
    const ok = await hotel();
    const bad = await hotel();
    const far = await hotel();
    const now = new Date();
    await seedConnection(ok.tenantId, {
      refreshToken: 'RT-OK',
      expiresAt: new Date(now.getTime() + 10 * DAY),
    });
    await seedConnection(bad.tenantId, {
      refreshToken: 'RT-RUIM',
      expiresAt: new Date(now.getTime() + 5 * DAY),
    });
    await seedConnection(far.tenantId, {
      refreshToken: 'RT-LONGE',
      expiresAt: new Date(now.getTime() + 90 * DAY),
    });
    const picky = new PickyMp('RT-RUIM');
    setMpClientForTests(picky);

    const result = await refreshExpiringTokens(ownerDb, { now: () => now });
    expect(result.refreshed).toBeGreaterThanOrEqual(1);
    expect(result.failed).toBeGreaterThanOrEqual(1);

    const refreshed = picky.callsTo('refresh').map((c) => c.args[0]);
    expect(refreshed).toEqual(expect.arrayContaining(['RT-OK', 'RT-RUIM']));
    expect(refreshed).not.toContain('RT-LONGE');

    const okRow = await connection(ok.tenantId);
    expect(okRow).toMatchObject({ status: 'CONNECTED' });
    expect(openSecret(okRow!.access_token_enc as string)).toMatch(/^FAKE-AT-/);
    expect(openSecret(okRow!.refresh_token_enc as string)).toMatch(/^FAKE-RT-/);
    expect((okRow!.expires_at as Date).getTime()).toBe(now.getTime() + 15_552_000 * 1000);

    expect(await connection(bad.tenantId)).toMatchObject({ status: 'NEEDS_RECONNECT' });
    expect(await audits(bad.tenantId, 'payments.token_refresh_failed')).toHaveLength(1);
    expect(await connection(far.tenantId)).toMatchObject({ status: 'CONNECTED' });
  });

  it('MP fora do ar: a conexão continua CONNECTED (tenta de novo amanhã), com o erro anotado', async () => {
    const h = await hotel();
    const now = new Date();
    await seedConnection(h.tenantId, {
      refreshToken: 'RT-INSTAVEL',
      expiresAt: new Date(now.getTime() + 3 * DAY),
    });
    class DownMp extends FakeMp {
      override async refresh(refreshToken: string) {
        if (refreshToken === 'RT-INSTAVEL') throw new MpError('UNAVAILABLE', 503, 'fora');
        return super.refresh(refreshToken);
      }
    }
    setMpClientForTests(new DownMp());
    const result = await refreshExpiringTokens(ownerDb, { now: () => now });
    expect(result.failed).toBeGreaterThanOrEqual(1);
    expect(await connection(h.tenantId)).toMatchObject({
      status: 'CONNECTED',
      last_error: 'UNAVAILABLE',
    });
  });
});

describe('connectTestAccount', () => {
  it('recusa em produção', async () => {
    const h = await hotel();
    vi.stubEnv('MP_TEST_ACCESS_TOKEN', 'TEST-123');
    vi.stubEnv('NODE_ENV', 'production');
    await expect(connectTestAccount(h.ownerHeaders, h.slug)).rejects.toBeInstanceOf(
      TestAccountUnavailableError,
    );
    expect(mp.calls).toHaveLength(0);
  });

  it('recusa sem MP_TEST_ACCESS_TOKEN', async () => {
    const h = await hotel();
    vi.stubEnv('MP_TEST_ACCESS_TOKEN', '');
    await expect(connectTestAccount(h.ownerHeaders, h.slug)).rejects.toBeInstanceOf(
      TestAccountUnavailableError,
    );
  });

  it('o gerente não conecta a conta de teste', async () => {
    const h = await hotel();
    vi.stubEnv('MP_TEST_ACCESS_TOKEN', 'TEST-123');
    await expect(connectTestAccount(h.managerHeaders, h.slug)).rejects.toBeInstanceOf(
      ForbiddenError,
    );
  });

  it('fora de produção conecta a conta de teste: live_mode false, sem refresh, 180 dias', async () => {
    const h = await hotel();
    vi.stubEnv('MP_TEST_ACCESS_TOKEN', 'TEST-123');
    const now = new Date('2031-03-01T10:00:00Z');
    await connectTestAccount(h.ownerHeaders, h.slug, { now: () => now });
    expect(mp.callsTo('me').map((c) => c.accessToken)).toEqual(['TEST-123']);
    const row = await connection(h.tenantId);
    expect(row).toMatchObject({ status: 'CONNECTED', live_mode: false, refresh_token_enc: null });
    expect((row!.expires_at as Date).getTime()).toBe(now.getTime() + 180 * DAY);
    expect(JSON.stringify(row)).not.toContain('TEST-123');
    expect(openSecret(row!.access_token_enc as string)).toBe('TEST-123');
  });
});

describe('getConnectionView', () => {
  it('nunca devolve tokens; o gerente vê o status, sem poder mexer', async () => {
    const h = await hotel();
    await seedConnection(h.tenantId, { accessToken: 'AT-SEMEADO' });
    const view = await getConnectionView(h.managerHeaders, h.slug);
    expect(view).toMatchObject({
      status: 'CONNECTED',
      nickname: 'HOTEL_TESTE',
      mpUserId: '900100',
      liveMode: false,
      canManage: false,
      testAccountAvailable: false,
    });
    expect(JSON.stringify(view)).not.toMatch(/AT-SEMEADO|RT-SEMEADO|access|refresh/i);
    const ownerView = await getConnectionView(h.ownerHeaders, h.slug);
    expect(ownerView.canManage).toBe(true);
  });

  it('sem conexão: status NONE', async () => {
    const h = await hotel();
    const view = await getConnectionView(h.ownerHeaders, h.slug);
    expect(view.status).toBe('NONE');
    expect(view.expiresAt).toBeNull();
  });

  it('a recepção não vê a tela (sem settings.manage)', async () => {
    const h = await hotel();
    const email = `mpconn-recepcao-${randomUUID().slice(0, 8)}@example.com`;
    emails.push(email);
    const res = await getAuth().api.signUpEmail({
      body: { name: 'Recepção', email, password: PASSWORD },
    });
    await owner.query(
      `insert into member (id, organization_id, user_id, role, created_at)
       values (gen_random_uuid(), $1, $2, 'front_desk', now())`,
      [h.tenantId, res.user.id],
    );
    await expect(
      getConnectionView(await signInHeaders(email, PASSWORD), h.slug),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe('rotas HTTP', () => {
  function req(path: string, headers?: Headers): Request {
    return new Request(`http://localhost:3000${path}`, { headers });
  }

  it('GET /api/mp/connect: sem sessão 403; gerente 403; dono é levado ao MP', async () => {
    const h = await hotel();
    expect((await connectRoute(req(`/api/mp/connect?slug=${h.slug}`))).status).toBe(403);
    expect(
      (await connectRoute(req(`/api/mp/connect?slug=${h.slug}`, h.managerHeaders))).status,
    ).toBe(403);
    expect((await connectRoute(req('/api/mp/connect', h.ownerHeaders))).status).toBe(403);
    expect(
      (await connectRoute(req('/api/mp/connect?slug=nao-existe-xyz', h.ownerHeaders))).status,
    ).toBe(403);
    const ok = await connectRoute(req(`/api/mp/connect?slug=${h.slug}`, h.ownerHeaders));
    expect(ok.status).toBe(302);
    expect(ok.headers.get('location')).toMatch(
      /^https:\/\/auth\.mercadopago\.com\/authorization\?/,
    );
    expect(ok.headers.get('cache-control')).toBe('no-store');
  });

  it('GET /api/mp/callback: sem state 400; state desconhecido 400', async () => {
    expect((await callbackRoute(req('/api/mp/callback?code=x'))).status).toBe(400);
    expect((await callbackRoute(req('/api/mp/callback?code=x&state=nao-existe'))).status).toBe(400);
  });

  it('GET /api/mp/callback: sucesso volta para Pagamentos com ?conectado=1', async () => {
    const h = await hotel();
    const state = new URL(
      (await startConnect(h.ownerHeaders, h.slug)).authorizeUrl,
    ).searchParams.get('state')!;
    const res = await callbackRoute(req(`/api/mp/callback?code=abc&state=${state}`));
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(
      `http://localhost:3000/${h.slug}/configuracoes/pagamentos?conectado=1`,
    );
    expect(await connection(h.tenantId)).toMatchObject({ status: 'CONNECTED' });
  });

  it('GET /api/mp/callback: hotel suspenso volta com ?erro=suspenso', async () => {
    const h = await hotel();
    const state = new URL(
      (await startConnect(h.ownerHeaders, h.slug)).authorizeUrl,
    ).searchParams.get('state')!;
    await owner.query("update tenant set status = 'SUSPENDED' where id = $1", [h.tenantId]);
    const res = await callbackRoute(req(`/api/mp/callback?code=abc&state=${state}`));
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(
      `http://localhost:3000/${h.slug}/configuracoes/pagamentos?erro=suspenso`,
    );
    expect(mp.callsTo('exchangeCode')).toHaveLength(0);
    expect(await connection(h.tenantId)).toBeUndefined();
  });

  it('GET /api/mp/callback: recusa no MP e dono rebaixado voltam com ?erro=', async () => {
    const h = await hotel();
    const s1 = new URL((await startConnect(h.ownerHeaders, h.slug)).authorizeUrl).searchParams.get(
      'state',
    )!;
    const denied = await callbackRoute(req(`/api/mp/callback?error=access_denied&state=${s1}`));
    expect(denied.headers.get('location')).toBe(
      `http://localhost:3000/${h.slug}/configuracoes/pagamentos?erro=negado`,
    );
    const s2 = new URL((await startConnect(h.ownerHeaders, h.slug)).authorizeUrl).searchParams.get(
      'state',
    )!;
    await owner.query(
      `update member set role = 'manager' where organization_id = $1 and user_id = $2`,
      [h.tenantId, h.ownerId],
    );
    const forbidden = await callbackRoute(req(`/api/mp/callback?code=abc&state=${s2}`));
    expect(forbidden.headers.get('location')).toBe(
      `http://localhost:3000/${h.slug}/configuracoes/pagamentos?erro=permissao`,
    );
    expect(await connection(h.tenantId)).toBeUndefined();
  });
});

describe('callback com sessão de outra pessoa (CSRF de vinculação de conta)', () => {
  function req(path: string, headers?: Headers): Request {
    return new Request(`http://localhost:3000${path}`, { headers });
  }

  it('state do dono A consumido com a sessão do dono B: recusa, nada gravado, MP não chamado', async () => {
    const a = await hotel();
    const b = await hotel();
    const state = new URL(
      (await startConnect(a.ownerHeaders, a.slug)).authorizeUrl,
    ).searchParams.get('state')!;
    const res = await callbackRoute(
      req(`/api/mp/callback?code=abc&state=${state}`, b.ownerHeaders),
    );
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(
      `http://localhost:3000/${a.slug}/configuracoes/pagamentos?erro=sessao`,
    );
    expect(mp.calls).toHaveLength(0);
    expect(await connection(a.tenantId)).toBeUndefined();
    expect(await connection(b.tenantId)).toBeUndefined();
    // O state foi consumido: não serve para outra tentativa.
    expect((await callbackRoute(req(`/api/mp/callback?code=abc&state=${state}`))).status).toBe(400);
  });

  it('completeConnect com sessionUserId diferente lança ConnectError("session")', async () => {
    const a = await hotel();
    const state = new URL(
      (await startConnect(a.ownerHeaders, a.slug)).authorizeUrl,
    ).searchParams.get('state')!;
    await expect(
      completeConnect({ state, code: 'c', sessionUserId: 'outro-usuario' }),
    ).rejects.toMatchObject({ reason: 'session', tenantSlug: a.slug });
    expect(mp.calls).toHaveLength(0);
  });

  it('com a sessão de quem iniciou, conecta normalmente', async () => {
    const a = await hotel();
    const state = new URL(
      (await startConnect(a.ownerHeaders, a.slug)).authorizeUrl,
    ).searchParams.get('state')!;
    const res = await callbackRoute(
      req(`/api/mp/callback?code=abc&state=${state}`, a.ownerHeaders),
    );
    expect(res.headers.get('location')).toBe(
      `http://localhost:3000/${a.slug}/configuracoes/pagamentos?conectado=1`,
    );
    expect(await connection(a.tenantId)).toMatchObject({ status: 'CONNECTED' });
  });
});

describe('oauth_state: privilégios', () => {
  it('a aplicação não lê o state nem o verificador direto (só pela função)', async () => {
    const h = await hotel();
    await startConnect(h.ownerHeaders, h.slug);
    const app = new pg.Client(process.env.TEST_DATABASE_APP_URL);
    await app.connect();
    try {
      await app.query('begin');
      await app.query(`select set_config('app.tenant_id', $1, true)`, [h.tenantId]);
      await expect(app.query('select state, code_verifier from oauth_state')).rejects.toThrow(
        /permission denied/,
      );
      await app.query('rollback');
      await app.query('begin');
      await app.query(`select set_config('app.tenant_id', $1, true)`, [h.tenantId]);
      await expect(app.query(`update oauth_state set used_at = now()`)).rejects.toThrow(
        /permission denied/,
      );
      await app.query('rollback');
    } finally {
      await app.end();
    }
  });
});
