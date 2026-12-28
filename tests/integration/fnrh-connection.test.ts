import { randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ZodError } from 'zod';

process.env.PAYMENTS_ENCRYPTION_KEY = randomBytes(32).toString('base64');

let requestHeaders = new Headers();
vi.mock('next/headers', () => ({ headers: async () => requestHeaders }));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));

import {
  connectFnrhAction,
  disconnectFnrhAction,
  setFnrhAutoSubmitAction,
  testFnrhAction,
} from '@/app/(app)/[tenantSlug]/configuracoes/fnrh/actions';
import { getFnrhAccess } from '@/modules/fnrh/access';
import { FakeFnrh } from '@/modules/fnrh/api/fake-client';
import { setFnrhClientForTests } from '@/modules/fnrh/api/get-client';
import {
  connectFnrh,
  disconnectFnrh,
  FnrhConnectError,
  getFnrhConnectionView,
  setFnrhAutoSubmit,
  testFnrhConnection,
} from '@/modules/fnrh/connection';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import type { Role } from '@/server/auth/permissions';
import { db } from '@/server/db/client';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { deleteTenantAsOwner } from '../setup/factories';

const PASSWORD = 'senha-super-segura';
const NO_SETTINGS = 'Você não tem permissão para mudar quartos e tarifas.';
const REJECTED = 'Usuário ou chave recusados pelo governo.';
const INPUT = {
  user: 'usuario-da-api',
  key: 'chave-super-secreta-123',
  requesterCpf: '123.456.789-09',
};

let owner: pg.Client;
const tenantIds: string[] = [];
let fake: FakeFnrh;

async function hotel(tag: string) {
  const suffix = `fnrhcon-${tag}-${randomUUID().slice(0, 6)}`;
  const email = `${suffix}@example.com`;
  const slug = `hotel-${suffix}`;
  const reg = await registerHotel({
    acceptTerms: true,
    ownerName: 'Maria Souza Lima',
    email,
    password: PASSWORD,
    hotelName: `Hotel ${suffix}`,
    slug,
  });
  tenantIds.push(reg.tenantId);
  const ownerHeaders = await signInHeaders(email, PASSWORD);
  async function headersOf(role: Role): Promise<Headers> {
    const memberEmail = `${role}-${suffix}@example.com`;
    const res = await getAuth().api.signUpEmail({
      body: { name: 'Membro da equipe', email: memberEmail, password: PASSWORD },
    });
    await owner.query(
      `insert into member (id, organization_id, user_id, role, created_at)
       values (gen_random_uuid(), $1, $2, $3, now())`,
      [reg.tenantId, res.user.id, role],
    );
    return signInHeaders(memberEmail, PASSWORD);
  }
  return { tenantId: reg.tenantId, slug, ownerHeaders, headersOf };
}

async function connectionRow(tenantId: string) {
  const { rows } = await owner.query<{
    user_enc: string;
    key_enc: string;
    requester_cpf_enc: string;
    requester_cpf_last4: string;
    status: string;
    auto_submit: boolean;
    last_error: string | null;
    last_checked_at: Date | null;
  }>('select * from fnrh_connection where tenant_id = $1', [tenantId]);
  return rows[0];
}

async function audits(tenantId: string, action: string) {
  const { rows } = await owner.query<{ metadata: unknown }>(
    'select metadata from audit_log where tenant_id = $1 and action = $2',
    [tenantId, action],
  );
  return rows.map((r) => r.metadata);
}

/** Reserva mínima com uma linha `fnrh_submission` no status dado. */
async function submission(tenantId: string, status: string, lastError: string | null = null) {
  const guestId = randomUUID();
  await owner.query(`insert into guest (id, tenant_id, name) values ($1, $2, 'Hóspede')`, [
    guestId,
    tenantId,
  ]);
  const reservationId = randomUUID();
  await owner.query(
    `insert into reservation (id, tenant_id, code, guest_id, channel, status, total, policy_snapshot)
     values ($1, $2, $3, $4, 'DESK', 'CHECKED_IN', 10000, '{}')`,
    [reservationId, tenantId, randomUUID().slice(0, 6).toUpperCase(), guestId],
  );
  const id = randomUUID();
  await owner.query(
    `insert into fnrh_submission (id, tenant_id, reservation_id, operation, status, last_error,
       idempotency_key, updated_at)
     values ($1, $2, $3, 'REGISTER', $4, $5, $6, now())`,
    [id, tenantId, reservationId, status, lastError, `${reservationId}:REGISTER:-`],
  );
  return id;
}

async function submissionRow(id: string) {
  const { rows } = await owner.query<{ status: string; last_error: string | null }>(
    'select status, last_error from fnrh_submission where id = $1',
    [id],
  );
  return rows[0];
}

function form(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  return fd;
}

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

beforeAll(() => {
  fake = new FakeFnrh();
  setFnrhClientForTests(fake);
});

afterAll(async () => {
  setFnrhClientForTests(null);
  for (const id of tenantIds) await deleteTenantAsOwner(owner, id);
  await owner.query(`delete from "user" where email like '%-fnrhcon-%'`);
  await owner.end();
  await db.$disconnect();
});

describe('connectFnrh', () => {
  it('CPF inválido: erro do Zod e nenhuma linha', async () => {
    const h = await hotel('cpf');
    await expect(
      connectFnrh(h.ownerHeaders, h.slug, { ...INPUT, requesterCpf: '123.456.789-00' }),
    ).rejects.toBeInstanceOf(ZodError);
    expect(await connectionRow(h.tenantId)).toBeUndefined();
    expect(fake.callsTo('testAccess').length).toBe(0);
  });

  it('governo responde 401: a cópia exata e nenhuma linha', async () => {
    const h = await hotel('401');
    fake.failNext('UNAUTHORIZED');
    const err = await connectFnrh(h.ownerHeaders, h.slug, INPUT).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FnrhConnectError);
    expect((err as Error).message).toBe(REJECTED);
    expect(await connectionRow(h.tenantId)).toBeUndefined();
    expect(await audits(h.tenantId, 'fnrh.connected')).toEqual([]);

    // Pela action, a pessoa vê a mesma frase.
    requestHeaders = h.ownerHeaders;
    fake.failNext('UNAUTHORIZED');
    const result = await connectFnrhAction(h.slug, null, form(INPUT));
    expect(result).toMatchObject({ ok: false, error: REJECTED });
    expect(await connectionRow(h.tenantId)).toBeUndefined();
  });

  it('governo fora do ar: aviso para tentar de novo e nenhuma linha', async () => {
    const h = await hotel('503');
    fake.failNext('UNAVAILABLE');
    await expect(connectFnrh(h.ownerHeaders, h.slug, INPUT)).rejects.toMatchObject({
      reason: 'unavailable',
    });
    expect(await connectionRow(h.tenantId)).toBeUndefined();
  });

  it('sucesso: selos v1, últimos 4 do CPF, CNPJ e Cadastur no hotel e audit vazio', async () => {
    const h = await hotel('ok');
    await connectFnrh(h.ownerHeaders, h.slug, {
      ...INPUT,
      cnpj: '11.222.333/0001-81',
      cadastur: '12.345678.10.0001-2',
    });
    const row = await connectionRow(h.tenantId);
    expect(row?.user_enc.startsWith('v1.')).toBe(true);
    expect(row?.key_enc.startsWith('v1.')).toBe(true);
    expect(row?.requester_cpf_enc.startsWith('v1.')).toBe(true);
    expect(row?.user_enc).not.toContain(INPUT.user);
    expect(row?.requester_cpf_last4).toBe('8909');
    expect(row?.status).toBe('CONNECTED');
    expect(row?.auto_submit).toBe(true);
    expect(await audits(h.tenantId, 'fnrh.connected')).toEqual([{}]);
    const { rows } = await owner.query('select cnpj, cadastur from tenant where id = $1', [
      h.tenantId,
    ]);
    expect(rows[0]).toEqual({ cnpj: '11222333000181', cadastur: '12.345678.10.0001-2' });
    // O teste no governo usou o CPF só com os dígitos.
    expect(fake.callsTo('testAccess').at(-1)).toMatchObject({
      user: INPUT.user,
      requesterCpf: '12345678909',
    });
    expect(await getFnrhAccess(h.tenantId)).toEqual({
      cred: { user: INPUT.user, key: INPUT.key, requesterCpf: '12345678909' },
      autoSubmit: true,
    });
  });

  it('reconectar sobrescreve os selos e mantém o envio automático escolhido', async () => {
    const h = await hotel('reconn');
    await connectFnrh(h.ownerHeaders, h.slug, INPUT);
    await setFnrhAutoSubmit(h.ownerHeaders, h.slug, { autoSubmit: false });
    await owner.query(
      `update fnrh_connection set status = 'NEEDS_RECONNECT', last_error = 'FNRH_401'
        where tenant_id = $1`,
      [h.tenantId],
    );
    await connectFnrh(h.ownerHeaders, h.slug, { ...INPUT, key: 'chave-nova-456' });
    const row = await connectionRow(h.tenantId);
    expect(row).toMatchObject({ status: 'CONNECTED', last_error: null, auto_submit: false });
    expect((await getFnrhAccess(h.tenantId))?.cred.key).toBe('chave-nova-456');
  });

  it('a recepção não conecta', async () => {
    const h = await hotel('front');
    const front = await h.headersOf('front_desk');
    await expect(connectFnrh(front, h.slug, INPUT)).rejects.toThrow();
    expect(await connectionRow(h.tenantId)).toBeUndefined();
  });
});

describe('getFnrhConnectionView', () => {
  it('sem conexão: NOT_CONNECTED, disponível com o fake', async () => {
    const h = await hotel('view0');
    const view = await getFnrhConnectionView(h.ownerHeaders, h.slug);
    expect(view).toMatchObject({
      available: true,
      environment: 'fake',
      status: 'NOT_CONNECTED',
      userMasked: null,
      cpfLast4: null,
    });
  });

  it('conectado: mascarado, nunca a chave, o usuário nem o CPF inteiros', async () => {
    const h = await hotel('view');
    await connectFnrh(h.ownerHeaders, h.slug, INPUT);
    await submission(h.tenantId, 'FAILED');
    await submission(h.tenantId, 'BLOCKED', 'FICHA_INCOMPLETA');
    await submission(h.tenantId, 'BLOCKED', 'FICHA_INCOMPLETA');
    await owner.query(
      `update fnrh_connection set last_import_at = now(), last_import_imported = 3,
         last_import_unmatched = 1, last_import_ambiguous = 2 where tenant_id = $1`,
      [h.tenantId],
    );
    const view = await getFnrhConnectionView(h.ownerHeaders, h.slug);
    expect(view.status).toBe('CONNECTED');
    expect(view.userMasked).toBe('us•••pi');
    expect(view.cpfLast4).toBe('8909');
    expect(view.counters).toEqual({
      failed: 1,
      blocked: 2,
      imported: 3,
      unmatched: 1,
      ambiguous: 2,
    });
    expect(view.lastImportAt).toBeInstanceOf(Date);
    const serialized = JSON.stringify(view);
    expect(serialized).not.toContain(INPUT.key);
    expect(serialized).not.toContain(INPUT.user);
    expect(serialized).not.toContain('12345678909');
    expect(serialized).not.toContain('v1.');
  });

  it('a recepção não vê', async () => {
    const h = await hotel('viewfront');
    const front = await h.headersOf('front_desk');
    await expect(getFnrhConnectionView(front, h.slug)).rejects.toThrow();
  });
});

describe('testFnrhConnection', () => {
  it('passou: anota a hora e limpa o erro', async () => {
    const h = await hotel('test');
    await connectFnrh(h.ownerHeaders, h.slug, INPUT);
    await owner.query(`update fnrh_connection set last_checked_at = null where tenant_id = $1`, [
      h.tenantId,
    ]);
    await testFnrhConnection(h.ownerHeaders, h.slug);
    const row = await connectionRow(h.tenantId);
    expect(row?.last_checked_at).toBeInstanceOf(Date);
    expect(row?.last_error).toBeNull();
  });

  it('401: a conexão pede reconexão, as PENDING param e a tela diz o motivo', async () => {
    const h = await hotel('test401');
    await connectFnrh(h.ownerHeaders, h.slug, INPUT);
    const pending = await submission(h.tenantId, 'PENDING');
    fake.failNext('UNAUTHORIZED');
    await expect(testFnrhConnection(h.ownerHeaders, h.slug)).rejects.toMatchObject({
      message: REJECTED,
    });
    expect(await connectionRow(h.tenantId)).toMatchObject({
      status: 'NEEDS_RECONNECT',
      last_error: 'FNRH_401',
    });
    expect(await submissionRow(pending)).toEqual({
      status: 'BLOCKED',
      last_error: 'CONEXAO_RECUSADA',
    });
  });

  it('sem conexão: pede para conectar antes', async () => {
    const h = await hotel('test0');
    await expect(testFnrhConnection(h.ownerHeaders, h.slug)).rejects.toMatchObject({
      reason: 'not_connected',
    });
  });
});

describe('disconnectFnrh', () => {
  it('apaga a linha e passa as PENDING a BLOCKED/SEM_CONEXAO, auditando sem valores', async () => {
    const h = await hotel('disc');
    await connectFnrh(h.ownerHeaders, h.slug, INPUT);
    const pending = await submission(h.tenantId, 'PENDING');
    const sent = await submission(h.tenantId, 'SENT');
    await disconnectFnrh(h.ownerHeaders, h.slug);
    expect(await connectionRow(h.tenantId)).toBeUndefined();
    expect(await submissionRow(pending)).toEqual({ status: 'BLOCKED', last_error: 'SEM_CONEXAO' });
    expect((await submissionRow(sent))?.status).toBe('SENT');
    expect(await audits(h.tenantId, 'fnrh.disconnected')).toEqual([{}]);
    expect((await getFnrhConnectionView(h.ownerHeaders, h.slug)).status).toBe('NOT_CONNECTED');
  });
});

describe('setFnrhAutoSubmit', () => {
  it('liga e desliga; sem conexão pede para conectar', async () => {
    const h = await hotel('auto');
    await expect(
      setFnrhAutoSubmit(h.ownerHeaders, h.slug, { autoSubmit: false }),
    ).rejects.toMatchObject({ reason: 'not_connected' });
    await connectFnrh(h.ownerHeaders, h.slug, INPUT);
    requestHeaders = h.ownerHeaders;
    const off = await setFnrhAutoSubmitAction(h.slug, null, form({ autoSubmit: '0' }));
    expect(off.ok).toBe(true);
    expect((await connectionRow(h.tenantId))?.auto_submit).toBe(false);
    await setFnrhAutoSubmitAction(h.slug, null, form({ autoSubmit: '1' }));
    expect((await connectionRow(h.tenantId))?.auto_submit).toBe(true);
    expect(await audits(h.tenantId, 'fnrh.auto_submit_changed')).toHaveLength(2);
  });
});

describe('actions da tela', () => {
  it('a recepção recebe recusa nas quatro, sem gravar nada', async () => {
    const h = await hotel('acts');
    await connectFnrh(h.ownerHeaders, h.slug, INPUT);
    requestHeaders = await h.headersOf('front_desk');
    const before = await connectionRow(h.tenantId);
    const calls = fake.calls.length;
    const results = [
      await connectFnrhAction(h.slug, null, form({ ...INPUT, key: 'outra' })),
      await testFnrhAction(h.slug),
      await disconnectFnrhAction(h.slug),
      await setFnrhAutoSubmitAction(h.slug, null, form({ autoSubmit: '0' })),
    ];
    for (const result of results) expect(result).toMatchObject({ ok: false, error: NO_SETTINGS });
    expect(await connectionRow(h.tenantId)).toEqual(before);
    expect(fake.calls.length).toBe(calls);
  });

  it('CPF inválido pela action: erro no campo', async () => {
    const h = await hotel('actcpf');
    requestHeaders = h.ownerHeaders;
    const result = await connectFnrhAction(
      h.slug,
      null,
      form({ ...INPUT, requesterCpf: '111.111.111-11' }),
    );
    expect(result).toMatchObject({
      ok: false,
      fieldErrors: { requesterCpf: 'CPF inválido. Confira os 11 números.' },
    });
  });
});
