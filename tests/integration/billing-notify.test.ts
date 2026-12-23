/**
 * Fase 6B, Tarefa 8: o job `billing.notify` envia os e-mails de cobrança da outbox. Reserva as
 * linhas (`SENDING` com `skip locked`), confere se a notificação ainda vale, manda só para os Donos
 * do hotel, refaz com espera e desiste na 6ª falha. Nenhum endereço vai para log, auditoria ou
 * para a própria linha.
 */
import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { approveSubscriptionPayment } from '@/modules/billing/subscription-sync';
import { db } from '@/server/db/client';
import type { OwnerQuery } from '@/server/db/owner';
import { withTenant } from '@/server/db/tenant';
import { sentEmails, type EmailMessage, type EmailSender } from '@/server/email/email';
import { runBillingNotify as runJob } from '@/worker/jobs/billing-notify';

import { ownerUrl } from '../setup/db';
import { createTenantAsOwner, deleteTenantAsOwner } from '../setup/factories';

const TAG = randomUUID().slice(0, 8);
const MIN = 60_000;
/** Fim do teste: 10/01/2034 ao meio-dia de São Paulo. */
const TRIAL_END = new Date('2034-01-10T15:00:00.000Z');
const at = (iso: string) => new Date(`${iso}T15:00:00.000Z`);

let owner: pg.Client;
const tenants: string[] = [];
const users: string[] = [];
const emails: string[] = [];

/** A owner sem filtro: o job roda `update` pela owner, que não cabe num `select * from (...)`. */
function ownerDb(): OwnerQuery {
  return {
    async query<R extends Record<string, unknown>>(text: string, values: unknown[] = []) {
      const { rows } = await owner.query(text, values);
      return { rows: rows as R[] };
    },
  };
}

async function tenant(opts: { status?: string; trialEndsAt?: Date } = {}): Promise<string> {
  const { id } = await createTenantAsOwner(owner);
  tenants.push(id);
  await owner.query(
    `update tenant set trial_ends_at = $2, status = $3::tenant_status where id = $1`,
    [id, opts.trialEndsAt ?? TRIAL_END, opts.status ?? 'TRIAL'],
  );
  return id;
}

/** Usuário com papel no hotel; devolve o e-mail. */
async function member(tenantId: string, role: 'owner' | 'manager' | 'reception'): Promise<string> {
  const userId = randomUUID();
  const email = `${role}-${userId.slice(0, 8)}-${TAG}@notify.example.com`;
  await owner.query(
    `insert into "user" (id, name, email, email_verified, created_at, updated_at)
     values ($1, $2, $3, true, now(), now())`,
    [userId, `Pessoa ${role}`, email],
  );
  await owner.query(
    `insert into member (id, organization_id, user_id, role, created_at)
     values (gen_random_uuid(), $1, $2, $3, now())`,
    [tenantId, userId, role],
  );
  users.push(userId);
  emails.push(email);
  return email;
}

async function notification(
  tenantId: string,
  kind: string,
  data: Record<string, unknown>,
  extra: { status?: string; lockedUntil?: Date } = {},
): Promise<string> {
  const { rows } = await owner.query<{ id: string }>(
    `insert into billing_notification (id, tenant_id, kind, dedupe_key, data, status, locked_until)
     values (gen_random_uuid(), $1, $2::billing_notification_kind, $3, $4,
             $5::billing_notification_status, $6)
     returning id::text`,
    [
      tenantId,
      kind,
      `test:${randomUUID()}`,
      JSON.stringify(data),
      extra.status ?? 'PENDING',
      extra.lockedUntil ?? null,
    ],
  );
  return rows[0]!.id;
}

async function row(id: string) {
  const { rows } = await owner.query<{
    status: string;
    attempts: number;
    next_attempt_at: Date;
    locked_until: Date | null;
    sent_at: Date | null;
    last_error: string | null;
    data: Record<string, unknown>;
  }>(
    `select status::text, attempts, next_attempt_at, locked_until, sent_at, last_error, data
       from billing_notification where id = $1`,
    [id],
  );
  return rows[0]!;
}

/** O job varrendo só os hotéis deste arquivo (o lote de fora fica para os outros). */
function runBillingNotify(
  deps: Parameters<typeof runJob>[0] = {},
  query: OwnerQuery = ownerDb(),
): ReturnType<typeof runJob> {
  return runJob({ ...deps, onlyTenantIds: [...tenants] }, query);
}

/** Só os e-mails deste arquivo (outras linhas pendentes do banco também podem sair). */
function mine(): EmailMessage[] {
  return sentEmails.filter((m) => emails.includes(m.to));
}

function to(address: string): EmailMessage[] {
  return sentEmails.filter((m) => m.to === address);
}

const confirmed = { amount: 19900, periodEnd: '2034-02-10T15:00:00.000Z', plan: 'POUSADA' };

/**
 * Hotel de fora deste arquivo com 60 linhas pendentes antigas: no banco compartilhado, os arquivos
 * que rodam antes deixam linhas na outbox (hotéis que não apagam), e elas vêm primeiro na ordem
 * por `next_attempt_at`. Com mais de 50 (o lote do job), a linha do teste ficava de fora (CI do
 * PR #10). Os testes daqui varrem só os hotéis do arquivo.
 */
let backlogTenant: string;

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
  ({ id: backlogTenant } = await createTenantAsOwner(owner));
  await owner.query(
    `insert into billing_notification (id, tenant_id, kind, dedupe_key, data, next_attempt_at)
     select gen_random_uuid(), $1, 'PAYMENT_CONFIRMED', 'backlog:' || g || ':' || $2, $3,
            now() - interval '1 day'
       from generate_series(1, 60) g`,
    [backlogTenant, TAG, JSON.stringify(confirmed)],
  );
});

beforeEach(() => {
  sentEmails.length = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  for (const id of [...tenants, backlogTenant]) await deleteTenantAsOwner(owner, id);
  if (users.length > 0) await owner.query(`delete from "user" where id = any($1)`, [users]);
  await owner.end();
  await db.$disconnect();
});

describe('runBillingNotify', () => {
  it('PAYMENT_CONFIRMED pendente: um e-mail para o Dono, linha SENT e auditoria sem endereço', async () => {
    const id = await tenant({ status: 'ACTIVE' });
    const dono = await member(id, 'owner');
    const notif = await notification(id, 'PAYMENT_CONFIRMED', confirmed);

    const now = at('2034-01-12');
    const result = await runBillingNotify({ now: () => now }, ownerDb());
    expect(result.sent).toBeGreaterThanOrEqual(1);

    expect(to(dono)).toHaveLength(1);
    expect(to(dono)[0]!.subject).toBe(
      `Pagamento confirmado: Hotel ${await slugOf(id)} até 10/02/2034`,
    );
    expect(to(dono)[0]!.idempotencyKey).toContain(notif);

    const r = await row(notif);
    expect(r.status).toBe('SENT');
    expect(r.sent_at?.toISOString()).toBe(now.toISOString());
    expect(JSON.stringify(r.data)).not.toContain('@');

    const { rows: audits } = await owner.query<{ metadata: Record<string, unknown> }>(
      `select metadata from audit_log
        where tenant_id = $1 and action = 'billing.notification_sent'`,
      [id],
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]!.metadata).toEqual({ kind: 'PAYMENT_CONFIRMED' });
    expect(JSON.stringify(audits[0]!.metadata)).not.toContain('@');
  });

  it('dois hotéis com Dono e Recepção: cada e-mail vai só para o Dono do hotel certo', async () => {
    const a = await tenant({ status: 'ACTIVE' });
    const b = await tenant({ status: 'ACTIVE' });
    const donoA = await member(a, 'owner');
    const recepA = await member(a, 'reception');
    const donoB = await member(b, 'owner');
    const recepB = await member(b, 'reception');
    await notification(a, 'PAYMENT_CONFIRMED', confirmed);
    await notification(b, 'PAYMENT_CONFIRMED', confirmed);

    await runBillingNotify({ now: () => at('2034-01-12') }, ownerDb());

    expect(to(donoA)).toHaveLength(1);
    expect(to(donoB)).toHaveLength(1);
    expect(to(donoA)[0]!.subject).toContain(`Hotel ${await slugOf(a)}`);
    expect(to(donoB)[0]!.subject).toContain(`Hotel ${await slugOf(b)}`);
    expect(to(recepA)).toHaveLength(0);
    expect(to(recepB)).toHaveLength(0);
  });

  it('sender que lança: refaz em 1, 5, 30, 120 e 720 min e vira FAILED na 6ª falha', async () => {
    const id = await tenant({ status: 'ACTIVE' });
    await member(id, 'owner');
    const notif = await notification(id, 'PAYMENT_CONFIRMED', confirmed);
    class ResendDown extends Error {
      override name = 'ResendDown';
    }
    const failing: EmailSender = {
      async send() {
        throw new ResendDown('fora do ar');
      },
    };
    vi.spyOn(console, 'error').mockImplementation(() => {});

    let now = at('2034-01-12');
    await runBillingNotify({ now: () => now, sender: failing }, ownerDb());
    let r = await row(notif);
    expect(r).toMatchObject({ status: 'PENDING', attempts: 1, last_error: 'ResendDown' });
    expect(r.next_attempt_at.toISOString()).toBe(new Date(now.getTime() + MIN).toISOString());
    expect(r.locked_until).toBeNull();

    // Antes da espera, a linha não é pega.
    await runBillingNotify({ now: () => now, sender: failing }, ownerDb());
    expect((await row(notif)).attempts).toBe(1);

    for (const [attempt, wait] of [
      [2, 5],
      [3, 30],
      [4, 120],
      [5, 720],
    ] as const) {
      now = new Date(r.next_attempt_at.getTime());
      await runBillingNotify({ now: () => now, sender: failing }, ownerDb());
      r = await row(notif);
      expect(r).toMatchObject({ status: 'PENDING', attempts: attempt });
      expect(r.next_attempt_at.toISOString()).toBe(
        new Date(now.getTime() + wait * MIN).toISOString(),
      );
    }

    now = new Date(r.next_attempt_at.getTime());
    const result = await runBillingNotify({ now: () => now, sender: failing }, ownerDb());
    expect(result.failed).toBeGreaterThanOrEqual(1);
    r = await row(notif);
    expect(r).toMatchObject({ status: 'FAILED', attempts: 6, last_error: 'ResendDown' });
    expect(r.sent_at).toBeNull();
  });

  it('duas execuções ao mesmo tempo com 3 linhas mandam 3 e-mails no total', async () => {
    const id = await tenant({ status: 'ACTIVE' });
    const dono = await member(id, 'owner');
    const ids = [
      await notification(id, 'PAYMENT_CONFIRMED', confirmed),
      await notification(id, 'PAYMENT_CONFIRMED', confirmed),
      await notification(id, 'PAYMENT_CONFIRMED', confirmed),
    ];
    const now = () => at('2034-01-12');

    await Promise.all([runBillingNotify({ now }, ownerDb()), runBillingNotify({ now }, ownerDb())]);

    expect(to(dono)).toHaveLength(3);
    for (const notif of ids) expect((await row(notif)).status).toBe('SENT');
  });

  it('SENDING com reserva vencida volta e é enviada; com reserva futura fica intocada', async () => {
    const id = await tenant({ status: 'ACTIVE' });
    const dono = await member(id, 'owner');
    const now = at('2034-01-12');
    const stale = await notification(id, 'PAYMENT_CONFIRMED', confirmed, {
      status: 'SENDING',
      lockedUntil: new Date(now.getTime() - MIN),
    });
    const lockedUntil = new Date(now.getTime() + 3 * MIN);
    const busy = await notification(id, 'PAYMENT_CONFIRMED', confirmed, {
      status: 'SENDING',
      lockedUntil,
    });

    await runBillingNotify({ now: () => now }, ownerDb());

    expect((await row(stale)).status).toBe('SENT');
    const b = await row(busy);
    expect(b.status).toBe('SENDING');
    expect(b.locked_until?.toISOString()).toBe(lockedUntil.toISOString());
    expect(b.attempts).toBe(0);
    expect(to(dono)).toHaveLength(1);
  });

  it('PAST_DUE ainda em atraso sai; o assunto é o do atraso', async () => {
    const id = await tenant({ status: 'PAST_DUE' });
    const dono = await member(id, 'owner');
    const notif = await notification(id, 'PAST_DUE', { paidUntil: TRIAL_END.toISOString() });

    await runBillingNotify({ now: () => at('2034-01-12') }, ownerDb());

    expect((await row(notif)).status).toBe('SENT');
    expect(to(dono).map((m) => m.subject)).toEqual([
      `Pagamento em atraso: Hotel ${await slugOf(id)}`,
    ]);
  });

  it('PAST_DUE pendente e o hotel paga antes do envio: SKIPPED e nenhum e-mail de atraso', async () => {
    const id = await tenant({ status: 'PAST_DUE' });
    const dono = await member(id, 'owner');
    const notif = await notification(id, 'PAST_DUE', { paidUntil: TRIAL_END.toISOString() });
    const now = at('2034-01-12');

    const { rows } = await owner.query<{ id: string }>(
      `insert into subscription_payment (id, tenant_id, plan, billing_cycle, amount, method, status,
                                         expires_at)
       values (gen_random_uuid(), $1, 'POUSADA', 'MONTHLY', 19900, 'PIX_MP', 'PENDING', $2)
       returning id::text`,
      [id, new Date(now.getTime() + 60 * MIN)],
    );
    await withTenant(id, (tx) => approveSubscriptionPayment(tx, id, rows[0]!.id, now));

    await runBillingNotify({ now: () => now }, ownerDb());

    const r = await row(notif);
    expect(r.status).toBe('SKIPPED');
    expect(r.sent_at).toBeNull();
    const subjects = to(dono).map((m) => m.subject);
    expect(subjects.some((s) => s.startsWith('Pagamento em atraso'))).toBe(false);
    // O Pix aprovado grava o PAYMENT_CONFIRMED, que sai normalmente.
    expect(subjects.some((s) => s.startsWith('Pagamento confirmado'))).toBe(true);
  });

  it('DUE_SOON com o vencimento antigo depois de um pagamento: SKIPPED', async () => {
    const id = await tenant({ status: 'ACTIVE' });
    const dono = await member(id, 'owner');
    const notif = await notification(id, 'DUE_SOON', {
      paidUntil: TRIAL_END.toISOString(),
      days: 3,
    });
    // Pagou: o vencimento passa para o fim do período novo.
    await owner.query(
      `insert into subscription (tenant_id, plan, billing_cycle, current_period_end, updated_at)
       values ($1, 'POUSADA', 'MONTHLY', $2, now())`,
      [id, at('2034-02-10')],
    );

    await runBillingNotify({ now: () => at('2034-01-08') }, ownerDb());

    expect((await row(notif)).status).toBe('SKIPPED');
    expect(to(dono)).toHaveLength(0);
  });

  it('DUE_SOON com o mesmo vencimento ainda em dia: sai', async () => {
    const id = await tenant();
    const dono = await member(id, 'owner');
    const notif = await notification(id, 'DUE_SOON', {
      paidUntil: TRIAL_END.toISOString(),
      days: 3,
    });

    await runBillingNotify({ now: () => at('2034-01-08') }, ownerDb());

    expect((await row(notif)).status).toBe('SENT');
    expect(to(dono).map((m) => m.subject)).toEqual([
      'Sua assinatura do Phzm Hotel vence em 3 dias',
    ]);
  });

  it('hotel sem Dono (só Gerente): SKIPPED com NO_RECIPIENTS e nada para o Gerente', async () => {
    const id = await tenant({ status: 'ACTIVE' });
    const gerente = await member(id, 'manager');
    const notif = await notification(id, 'PAYMENT_CONFIRMED', confirmed);

    await runBillingNotify({ now: () => at('2034-01-12') }, ownerDb());

    const r = await row(notif);
    expect(r).toMatchObject({ status: 'SKIPPED', last_error: 'NO_RECIPIENTS', attempts: 0 });
    expect(to(gerente)).toHaveLength(0);

    // Não volta a ser tentada.
    await runBillingNotify({ now: () => at('2034-01-13') }, ownerDb());
    expect((await row(notif)).status).toBe('SKIPPED');
  });

  it('TERMS_UPDATED de versão que já não é a próxima nem a vigente: SKIPPED, nenhum e-mail', async () => {
    const id = await tenant();
    const dono = await member(id, 'owner');
    const notif = await notification(id, 'TERMS_UPDATED', {
      version: '2026-12-18',
      effectiveAt: '2026-12-18T03:00:00.000Z',
    });

    // Em 2034 a vigente é a 2026-12-22 e não há próxima.
    await runBillingNotify({ now: () => at('2034-01-05') }, ownerDb());

    expect(await row(notif)).toMatchObject({ status: 'SKIPPED', last_error: 'STALE' });
    expect(to(dono)).toHaveLength(0);
  });

  it('TERMS_UPDATED da versão anunciada: enviada ao Dono', async () => {
    const id = await tenant();
    const dono = await member(id, 'owner');
    const notif = await notification(id, 'TERMS_UPDATED', {
      version: '2026-12-22',
      effectiveAt: '2027-01-07T03:00:00.000Z',
    });

    // Durante o aviso prévio: a 2026-12-22 ainda é a próxima.
    await runBillingNotify({ now: () => at('2026-12-28') }, ownerDb());

    expect((await row(notif)).status).toBe('SENT');
    expect(to(dono).map((m) => m.subject)).toEqual([
      'Os Termos de uso do Phzm Hotel vão mudar em 07/01/2027',
    ]);
  });

  it('console.info e console.error não recebem nenhum endereço', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const id = await tenant({ status: 'ACTIVE' });
    await member(id, 'owner');
    await notification(id, 'PAYMENT_CONFIRMED', confirmed);
    await runBillingNotify({ now: () => at('2034-01-12') }, ownerDb());

    // O erro do provedor traz o endereço na mensagem: nem ela vai para o log ou para a linha.
    const failingId = await tenant({ status: 'ACTIVE' });
    await member(failingId, 'owner');
    const failingNotif = await notification(failingId, 'PAYMENT_CONFIRMED', confirmed);
    await runBillingNotify(
      {
        now: () => at('2034-01-12'),
        sender: {
          async send(msg) {
            throw new Error(`Falha ao enviar e-mail para ${msg.to}`);
          },
        },
      },
      ownerDb(),
    );

    expect(mine().length).toBeGreaterThanOrEqual(1);
    const failed = await row(failingNotif);
    expect(failed).toMatchObject({ status: 'PENDING', attempts: 1, last_error: 'Error' });
    const logged = [...info.mock.calls, ...error.mock.calls].flat().map(String).join('\n');
    expect(logged).not.toContain('@');
    for (const address of emails) expect(logged).not.toContain(address);
  });

  it('sem onlyTenantIds (como o worker): varre todos os hotéis e reserva no máximo 50 linhas', async () => {
    const result = await runJob({ now: () => at('2034-01-12') }, ownerDb());
    expect(result.sent + result.skipped + result.retried + result.failed).toBe(50);
    const { rows } = await owner.query<{ n: number }>(
      `select count(*)::int as n from billing_notification
        where tenant_id = $1 and status <> 'PENDING'`,
      [backlogTenant],
    );
    expect(rows[0]!.n).toBeGreaterThanOrEqual(1);
  });
});

async function slugOf(id: string): Promise<string> {
  const { rows } = await owner.query<{ slug: string }>('select slug from tenant where id = $1', [
    id,
  ]);
  return rows[0]!.slug;
}
