import { randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

process.env.PAYMENTS_ENCRYPTION_KEY = randomBytes(32).toString('base64');

import { getFnrhAccess, markFnrhNeedsReconnect } from '@/modules/fnrh/access';
import { sealBound } from '@/server/security/secrets';

import { ownerUrl } from '../setup/db';
import { createTenantAsOwner, deleteTenantAsOwner } from '../setup/factories';

let owner: pg.Client;
const tenants: string[] = [];

const CRED = { user: 'usuario-api', key: 'chave-api', requesterCpf: '52998224725' };

beforeAll(async () => {
  owner = new pg.Client({ connectionString: ownerUrl() });
  await owner.connect();
});

afterAll(async () => {
  for (const id of tenants) await deleteTenantAsOwner(owner, id);
  await owner.end();
});

async function hotel(): Promise<string> {
  const t = await createTenantAsOwner(owner, { slug: `fnrhacc-${randomUUID().slice(0, 8)}` });
  tenants.push(t.id);
  return t.id;
}

async function connect(
  tenantId: string,
  opts: { status?: 'CONNECTED' | 'NEEDS_RECONNECT'; autoSubmit?: boolean; aad?: string } = {},
): Promise<void> {
  const aad = opts.aad ?? tenantId;
  await owner.query(
    `insert into fnrh_connection (tenant_id, user_enc, key_enc, requester_cpf_enc, requester_cpf_last4,
       status, auto_submit, connected_by_user_id, updated_at)
     values ($1, $2, $3, $4, '4725', $5, $6, 'user-1', now())`,
    [
      tenantId,
      sealBound(CRED.user, 'credentials', aad),
      sealBound(CRED.key, 'credentials', aad),
      sealBound(CRED.requesterCpf, 'credentials', aad),
      opts.status ?? 'CONNECTED',
      opts.autoSubmit ?? true,
    ],
  );
}

/** Reserva mínima com uma linha `fnrh_submission` no status dado. */
async function submission(tenantId: string, status: string): Promise<string> {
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
    `insert into fnrh_submission (id, tenant_id, reservation_id, operation, status, idempotency_key, updated_at)
     values ($1, $2, $3, 'REGISTER', $4, $5, now())`,
    [id, tenantId, reservationId, status, `${reservationId}:REGISTER:-`],
  );
  return id;
}

async function connectionRow(tenantId: string) {
  const { rows } = await owner.query<{ status: string; last_error: string | null }>(
    'select status, last_error from fnrh_connection where tenant_id = $1',
    [tenantId],
  );
  return rows[0];
}

async function submissionRow(id: string) {
  const { rows } = await owner.query<{ status: string; last_error: string | null }>(
    'select status, last_error from fnrh_submission where id = $1',
    [id],
  );
  return rows[0];
}

async function audits(tenantId: string, action: string) {
  const { rows } = await owner.query<{ metadata: unknown; actor_user_id: string | null }>(
    'select metadata, actor_user_id from audit_log where tenant_id = $1 and action = $2',
    [tenantId, action],
  );
  return rows;
}

describe('getFnrhAccess', () => {
  it('sem conexão → null', async () => {
    expect(await getFnrhAccess(await hotel())).toBeNull();
  });

  it('CONNECTED → credencial aberta e autoSubmit', async () => {
    const t = await hotel();
    await connect(t, { autoSubmit: false });
    expect(await getFnrhAccess(t)).toEqual({ cred: CRED, autoSubmit: false });
  });

  it('NEEDS_RECONNECT → null', async () => {
    const t = await hotel();
    await connect(t, { status: 'NEEDS_RECONNECT' });
    expect(await getFnrhAccess(t)).toBeNull();
  });

  it('selo de outro hotel não abre: null e a conexão vira NEEDS_RECONNECT', async () => {
    const t = await hotel();
    await connect(t, { aad: randomUUID() });
    expect(await getFnrhAccess(t)).toBeNull();
    expect(await connectionRow(t)).toEqual({
      status: 'NEEDS_RECONNECT',
      last_error: 'SELO_INVALIDO',
    });
  });
});

describe('markFnrhNeedsReconnect', () => {
  it('marca a conexão, bloqueia as PENDING do hotel e audita sem valores', async () => {
    const t = await hotel();
    await connect(t);
    const pending = await submission(t, 'PENDING');
    const sent = await submission(t, 'SENT');
    const other = await hotel();
    await connect(other);
    const otherPending = await submission(other, 'PENDING');

    await markFnrhNeedsReconnect(t, 'FNRH_UNAUTHORIZED', CRED);

    expect(await connectionRow(t)).toEqual({
      status: 'NEEDS_RECONNECT',
      last_error: 'FNRH_UNAUTHORIZED',
    });
    expect(await submissionRow(pending)).toEqual({
      status: 'BLOCKED',
      last_error: 'CONEXAO_RECUSADA',
    });
    expect((await submissionRow(sent))?.status).toBe('SENT');
    expect((await submissionRow(otherPending))?.status).toBe('PENDING');
    expect((await connectionRow(other))?.status).toBe('CONNECTED');
    const rows = await audits(t, 'fnrh.connection_rejected');
    expect(rows).toEqual([{ metadata: { reason: 'FNRH_UNAUTHORIZED' }, actor_user_id: null }]);
    expect(JSON.stringify(rows)).not.toContain(CRED.requesterCpf);
  });

  it('credencial recusada diferente da guardada (trocada no meio) → nada muda', async () => {
    const t = await hotel();
    await connect(t);
    const pending = await submission(t, 'PENDING');
    await markFnrhNeedsReconnect(t, 'FNRH_UNAUTHORIZED', { ...CRED, key: 'chave-antiga' });
    expect((await connectionRow(t))?.status).toBe('CONNECTED');
    expect((await submissionRow(pending))?.status).toBe('PENDING');
    expect(await audits(t, 'fnrh.connection_rejected')).toHaveLength(0);
  });

  it('sem conexão ou já NEEDS_RECONNECT → nada muda', async () => {
    const t = await hotel();
    const pending = await submission(t, 'PENDING');
    await markFnrhNeedsReconnect(t, 'FNRH_UNAUTHORIZED');
    expect((await submissionRow(pending))?.status).toBe('PENDING');

    const t2 = await hotel();
    await connect(t2, { status: 'NEEDS_RECONNECT' });
    await markFnrhNeedsReconnect(t2, 'OUTRO');
    expect(await connectionRow(t2)).toEqual({ status: 'NEEDS_RECONNECT', last_error: null });
    expect(await audits(t2, 'fnrh.connection_rejected')).toHaveLength(0);
  });
});
