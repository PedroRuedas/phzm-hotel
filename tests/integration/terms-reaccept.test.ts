/**
 * Fase 6B, Tarefa 11: reaceite dos termos. O Dono com aceite anterior à versão vigente é levado à
 * página de reaceite (por página, com o papel do hotel da URL), aceita uma vez só, e o tick avisa
 * por e-mail durante o aviso prévio. Os outros papéis seguem usando o painel.
 */
import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

let requestHeaders = new Headers();
vi.mock('next/headers', () => ({ headers: async () => requestHeaders }));

import { redirectIfTermsPending } from '@/app/(app)/[tenantSlug]/_lib/terms-gate';
import PrintPage from '@/app/(app)/[tenantSlug]/reservas/[code]/dados/imprimir/page';
import { acceptTermsAction } from '@/app/(app)/[tenantSlug]/termos-atualizados/actions';
import { termsKey } from '@/modules/billing/notifications';
import { REAL_TERMS_VERSIONS } from '@/modules/billing/terms';
import {
  TERMS_VERSION_GONE,
  TermsVersionNotAcceptableError,
  acceptTerms,
  termsStatusFor,
} from '@/modules/billing/terms-acceptance';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { db } from '@/server/db/client';
import type { OwnerQuery } from '@/server/db/owner';
import { getTenantContext } from '@/server/tenant-context';
import { runBillingTick } from '@/worker/jobs/billing-tick';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createTenantAsOwner, deleteTenantAsOwner } from '../setup/factories';

const DAY = 24 * 60 * 60 * 1000;
const TAG = randomUUID().slice(0, 8);
const PASSWORD = 'senha-super-segura';
const NEW = REAL_TERMS_VERSIONS[1]!;
/** Durante o aviso prévio da `2026-12-22`. */
const DURING_NOTICE = new Date(NEW.effectiveAt.getTime() - 5 * DAY);
/** Um dia depois da vigência da `2026-12-22`. */
const AFTER = new Date(NEW.effectiveAt.getTime() + DAY);
/** Versão antiga fora da lista: vale como anterior a qualquer vigente, em qualquer data real. */
const LEGACY = '2026-12-01';

let owner: pg.Client;
const tenants: string[] = [];

type Hotel = { tenantId: string; slug: string; email: string };

async function hotel(name: string, now = DURING_NOTICE): Promise<Hotel> {
  const slug = `reaceite-${name}-${TAG}`;
  const email = `reaceite-${name}-${TAG}@example.com`;
  const { tenantId } = await registerHotel(
    {
      acceptTerms: true,
      ownerName: 'Helena Prado',
      email,
      password: PASSWORD,
      hotelName: `Pousada ${name} ${TAG}`,
      slug,
      // Como o formulário no aviso: a próxima aparece junto da vigente (registerHotel só grava
      // se ela for a anunciada em `now`).
      acceptedUpcomingTermsVersion: NEW.version,
    },
    { now: () => now },
  );
  tenants.push(tenantId);
  return { tenantId, slug, email };
}

/** Novo usuário com papel no hotel; devolve o e-mail. */
async function memberOf(h: Hotel, role: string, name: string): Promise<string> {
  const email = `reaceite-${name}-${TAG}@example.com`;
  const res = await getAuth().api.signUpEmail({
    body: { name: 'Pessoa', email, password: PASSWORD },
  });
  await addMember(h, res.user.id, role);
  return email;
}

async function addMember(h: Hotel, userId: string, role: string): Promise<void> {
  await owner.query(
    `insert into member (id, organization_id, user_id, role, created_at)
     values (gen_random_uuid(), $1, $2, $3, now())`,
    [h.tenantId, userId, role],
  );
}

async function setTermsVersion(h: { tenantId: string }, version: string | null): Promise<void> {
  await owner.query('update subscription set terms_version = $2 where tenant_id = $1', [
    h.tenantId,
    version,
  ]);
}

async function acceptances(tenantId: string) {
  const { rows } = await owner.query<{ version: string; source: string; user_id: string }>(
    `select version, source::text, user_id from terms_acceptance where tenant_id = $1
      order by accepted_at, version`,
    [tenantId],
  );
  return rows;
}

async function termsAudits(tenantId: string) {
  const { rows } = await owner.query<{ metadata: Record<string, unknown> }>(
    `select metadata from audit_log where tenant_id = $1 and action = 'tenant.terms_accepted'
      order by created_at, id`,
    [tenantId],
  );
  return rows.map((r) => r.metadata);
}

async function subscriptionOf(tenantId: string) {
  const { rows } = await owner.query<{ terms_version: string | null }>(
    'select terms_version from subscription where tenant_id = $1',
    [tenantId],
  );
  return rows[0]!;
}

async function digestOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    return (error as { digest?: string }).digest ?? String(error);
  }
  return 'não lançou';
}

/** Só os hotéis deste arquivo: os outros arquivos rodam no mesmo banco. */
function only(...tenantIds: string[]): OwnerQuery {
  return {
    async query<R extends Record<string, unknown>>(text: string, values: unknown[] = []) {
      const { rows } = await owner.query(
        `select * from (${text}) q where q.tenant_id = any($${values.length + 1}::text[])`,
        [...values, tenantIds],
      );
      return { rows: rows as R[] };
    },
  };
}

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterAll(async () => {
  for (const id of tenants) await deleteTenantAsOwner(owner, id);
  await owner.query(`delete from "user" where email like $1`, [`reaceite-%-${TAG}@example.com`]);
  await owner.end();
  await db.$disconnect();
});

describe('termsStatusFor', () => {
  it('depois da vigência, aceite da anterior: pendente; o papel não muda o pendente', async () => {
    const h = await hotel('status');
    await setTermsVersion(h, '2026-12-18');
    const asOwner = await termsStatusFor(h.tenantId, 'owner', AFTER);
    expect(asOwner).toMatchObject({ pending: true, unaccepted: false, canAccept: true });
    expect(asOwner.current.version).toBe('2026-12-22');
    const asDesk = await termsStatusFor(h.tenantId, 'front_desk', AFTER);
    expect(asDesk).toMatchObject({ pending: true, canAccept: false });
  });

  it('durante o aviso, aceite da anterior: não pendente, mas a próxima falta', async () => {
    const h = await hotel('aviso');
    await setTermsVersion(h, '2026-12-18');
    const status = await termsStatusFor(h.tenantId, 'owner', DURING_NOTICE);
    expect(status).toMatchObject({ pending: false, upcomingUnaccepted: true });
    expect(status.upcoming?.version).toBe('2026-12-22');
  });

  it('hotel com termsVersion nulo ou sem Subscription: pending false (só a faixa)', async () => {
    const h = await hotel('nulo');
    await setTermsVersion(h, null);
    expect(await termsStatusFor(h.tenantId, 'owner', AFTER)).toMatchObject({
      pending: false,
      unaccepted: true,
    });
    const { id } = await createTenantAsOwner(owner);
    tenants.push(id);
    expect(await termsStatusFor(id, 'owner', AFTER)).toMatchObject({
      pending: false,
      unaccepted: true,
    });
  });
});

describe('redirectIfTermsPending', () => {
  it('Dono no hotel A e Recepção no hotel B, os dois pendentes: redireciona só em A', async () => {
    const a = await hotel('dono-a');
    const b = await hotel('dono-b');
    const userA = await db.user.findUniqueOrThrow({ where: { email: a.email } });
    await addMember(b, userA.id, 'front_desk');
    await setTermsVersion(a, '2026-12-18');
    await setTermsVersion(b, '2026-12-18');

    requestHeaders = await signInHeaders(a.email, PASSWORD);
    const ctxA = await getTenantContext(a.slug);
    const ctxB = await getTenantContext(b.slug);
    expect(ctxA.role).toBe('owner');
    expect(ctxB.role).toBe('front_desk');

    expect(await digestOf(() => redirectIfTermsPending(ctxA, { now: () => AFTER }))).toMatch(
      new RegExp(`^NEXT_REDIRECT;.*;/${a.slug}/termos-atualizados;`),
    );
    await expect(redirectIfTermsPending(ctxB, { now: () => AFTER })).resolves.toBeUndefined();
  });

  it('Recepção com o hotel pendente: a página não redireciona', async () => {
    const h = await hotel('recepcao');
    const desk = await memberOf(h, 'front_desk', 'recepcao-membro');
    await setTermsVersion(h, '2026-12-18');
    requestHeaders = await signInHeaders(desk, PASSWORD);
    const ctx = await getTenantContext(h.slug);
    await expect(redirectIfTermsPending(ctx, { now: () => AFTER })).resolves.toBeUndefined();
  });

  it('hotel com termsVersion nulo: o Dono não é redirecionado', async () => {
    const h = await hotel('nulo-dono');
    await setTermsVersion(h, null);
    requestHeaders = await signInHeaders(h.email, PASSWORD);
    const ctx = await getTenantContext(h.slug);
    await expect(redirectIfTermsPending(ctx, { now: () => AFTER })).resolves.toBeUndefined();
  });

  it('imprimir com o Dono pendente: redireciona antes e nenhum guest.exported é gravado', async () => {
    const h = await hotel('imprimir');
    await setTermsVersion(h, LEGACY);
    requestHeaders = await signInHeaders(h.email, PASSWORD);
    const digest = await digestOf(() =>
      PrintPage({
        params: Promise.resolve({ tenantSlug: h.slug, code: 'ABC234' }),
        searchParams: Promise.resolve({}),
      } as Parameters<typeof PrintPage>[0]),
    );
    expect(digest).toMatch(new RegExp(`^NEXT_REDIRECT;.*;/${h.slug}/termos-atualizados;`));
    const { rows } = await owner.query<{ n: number }>(
      `select count(*)::int as n from audit_log where tenant_id = $1 and action = 'guest.exported'`,
      [h.tenantId],
    );
    expect(rows[0]!.n).toBe(0);
  });
});

describe('acceptTerms', () => {
  it('o Dono aceita: linha REACCEPT, Subscription e auditoria; de novo não grava nada', async () => {
    const h = await hotel('aceita');
    await setTermsVersion(h, '2026-12-18');
    const before = await acceptances(h.tenantId);
    const headers = await signInHeaders(h.email, PASSWORD);

    await expect(
      acceptTerms(headers, h.slug, { version: '2026-12-22' }, { now: () => AFTER }),
    ).resolves.toEqual({ accepted: true });
    const after = await acceptances(h.tenantId);
    expect(after).toHaveLength(before.length + 1);
    expect(after.at(-1)).toMatchObject({ version: '2026-12-22', source: 'REACCEPT' });
    expect((await subscriptionOf(h.tenantId)).terms_version).toBe('2026-12-22');
    expect((await termsAudits(h.tenantId)).at(-1)).toEqual({
      termsVersion: '2026-12-22',
      source: 'REACCEPT',
    });
    expect(await termsStatusFor(h.tenantId, 'owner', AFTER)).toMatchObject({ pending: false });

    // Idempotente: a mesma versão de novo não grava linha nem auditoria.
    const audits = (await termsAudits(h.tenantId)).length;
    await expect(
      acceptTerms(headers, h.slug, { version: '2026-12-22' }, { now: () => AFTER }),
    ).resolves.toEqual({ accepted: false });
    expect(await acceptances(h.tenantId)).toHaveLength(after.length);
    expect(await termsAudits(h.tenantId)).toHaveLength(audits);
  });

  it('versão 2026-12-18 depois da vigência da nova: recusa com a mensagem', async () => {
    const h = await hotel('velha');
    await setTermsVersion(h, LEGACY);
    const headers = await signInHeaders(h.email, PASSWORD);
    const before = await acceptances(h.tenantId);
    const attempt = acceptTerms(headers, h.slug, { version: '2026-12-18' }, { now: () => AFTER });
    await expect(attempt).rejects.toBeInstanceOf(TermsVersionNotAcceptableError);
    await expect(attempt).rejects.toThrow(TERMS_VERSION_GONE);
    expect(await acceptances(h.tenantId)).toEqual(before);
  });

  it('durante o aviso, o Dono pode aceitar a próxima antes da vigência', async () => {
    const h = await hotel('antes');
    await setTermsVersion(h, '2026-12-18');
    const headers = await signInHeaders(h.email, PASSWORD);
    await expect(
      acceptTerms(headers, h.slug, { version: '2026-12-22' }, { now: () => DURING_NOTICE }),
    ).resolves.toEqual({ accepted: true });
    expect(await termsStatusFor(h.tenantId, 'owner', DURING_NOTICE)).toMatchObject({
      upcomingUnaccepted: false,
    });
  });
});

describe('acceptTermsAction', () => {
  /** A versão que a action aceita agora (data real): a próxima, se houver; senão a vigente. */
  function liveVersion(): string {
    const now = Date.now();
    const upcoming = REAL_TERMS_VERSIONS.find((v) => v.effectiveAt.getTime() > now);
    return (upcoming ?? REAL_TERMS_VERSIONS.at(-1)!).version;
  }

  function form(version: string): FormData {
    const f = new FormData();
    f.set('version', version);
    return f;
  }

  it('Recepção recebe recusa e nada é gravado', async () => {
    const h = await hotel('acao-recepcao');
    const desk = await memberOf(h, 'front_desk', 'acao-recepcao-membro');
    await setTermsVersion(h, LEGACY);
    requestHeaders = await signInHeaders(desk, PASSWORD);
    const before = await acceptances(h.tenantId);
    const result = await acceptTermsAction(h.slug, null, form(liveVersion()));
    expect(result).toMatchObject({
      ok: false,
      error: 'Só o dono do hotel pode aceitar os termos novos.',
    });
    expect(await acceptances(h.tenantId)).toEqual(before);
  });

  it('hotel SUSPENDED: o Dono aceita e volta ao painel', async () => {
    const h = await hotel('suspenso');
    await owner.query(`update tenant set status = 'SUSPENDED' where id = $1`, [h.tenantId]);
    await setTermsVersion(h, LEGACY);
    requestHeaders = await signInHeaders(h.email, PASSWORD);
    const digest = await digestOf(() => acceptTermsAction(h.slug, null, form(liveVersion())));
    expect(digest).toMatch(new RegExp(`^NEXT_REDIRECT;.*;/${h.slug};`));
    // O cadastro foi gravado com a data do aviso (futura): filtra pela origem, não pela ordem.
    const reaccepted = (await acceptances(h.tenantId)).filter((r) => r.source === 'REACCEPT');
    expect(reaccepted.map((r) => r.version)).toEqual([liveVersion()]);
  });

  it('versão que não vale mais: a mensagem volta no resultado', async () => {
    const h = await hotel('acao-velha');
    await setTermsVersion(h, LEGACY);
    requestHeaders = await signInHeaders(h.email, PASSWORD);
    const result = await acceptTermsAction(h.slug, null, form('1999-01-01'));
    expect(result).toMatchObject({ ok: false, error: TERMS_VERSION_GONE });
  });
});

describe('billing.tick: aviso dos termos', () => {
  it('versão próxima e dois hotéis (um SUSPENDED): uma TERMS_UPDATED; o segundo tick não grava', async () => {
    const active = await createTenantAsOwner(owner);
    const suspended = await createTenantAsOwner(owner);
    tenants.push(active.id, suspended.id);
    await owner.query(`update tenant set trial_ends_at = $2 where id = $1`, [
      active.id,
      new Date('2027-06-01T15:00:00Z'),
    ]);
    // Vencido há mais de 60 dias: o próprio tick mantém SUSPENDED.
    await owner.query(`update tenant set trial_ends_at = $2, status = 'SUSPENDED' where id = $1`, [
      suspended.id,
      new Date('2026-09-01T15:00:00Z'),
    ]);
    // Hotel cadastrado no aviso: já aceitou a próxima e não recebe o aviso.
    const signedUp = await hotel('tick-cadastro');
    const scoped = only(active.id, suspended.id, signedUp.tenantId);

    const first = await runBillingTick({ now: () => DURING_NOTICE }, scoped);
    expect(first.termsNotices).toBe(1);
    const { rows } = await owner.query<{
      tenant_id: string;
      kind: string;
      dedupe_key: string;
      status: string;
      data: Record<string, unknown>;
    }>(
      `select tenant_id::text, kind::text, dedupe_key, status::text, data from billing_notification
        where tenant_id = any($1::uuid[]) and kind = 'TERMS_UPDATED'`,
      [[active.id, suspended.id, signedUp.tenantId]],
    );
    expect(rows).toEqual([
      {
        tenant_id: active.id,
        kind: 'TERMS_UPDATED',
        dedupe_key: termsKey('2026-12-22'),
        status: 'PENDING',
        data: { version: '2026-12-22', effectiveAt: NEW.effectiveAt.toISOString() },
      },
    ]);

    const second = await runBillingTick({ now: () => DURING_NOTICE }, scoped);
    expect(second.termsNotices).toBe(0);
  });

  it('sem versão próxima, o tick não grava aviso', async () => {
    const t = await createTenantAsOwner(owner);
    tenants.push(t.id);
    await owner.query(`update tenant set trial_ends_at = $2 where id = $1`, [
      t.id,
      new Date('2027-06-01T15:00:00Z'),
    ]);
    const result = await runBillingTick({ now: () => AFTER }, only(t.id));
    expect(result.termsNotices).toBe(0);
  });
});
