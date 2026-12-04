import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

let requestHeaders = new Headers();
vi.mock('next/headers', () => ({ headers: async () => requestHeaders }));

import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { UnauthorizedError } from '@/server/auth/errors';
import { db } from '@/server/db/client';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { deleteTenantBySlugAsOwner } from '../setup/factories';

/**
 * Toda Server Action é um endpoint público: cada export dos `actions.ts` de quartos e
 * tarifas é chamado sem sessão (e por um papel sem `settings.manage`) e precisa recusar.
 * A lista vem do próprio módulo, então uma action nova entra no teste sozinha.
 */
const MODULES = {
  quartos: () => import('@/app/(app)/[tenantSlug]/quartos/actions'),
  tarifas: () => import('@/app/(app)/[tenantSlug]/tarifas/actions'),
} as const;

type AnyAction = (slug: string, prev: unknown, formData: FormData) => Promise<unknown>;

async function actionsOf(name: keyof typeof MODULES): Promise<Array<[string, AnyAction]>> {
  const entries = Object.entries(await MODULES[name]());
  // "use server" só pode exportar funções async; qualquer outra coisa é um helper fora do lugar.
  for (const [key, value] of entries) {
    expect(typeof value, `${name}/actions.ts exporta "${key}", que não é action`).toBe('function');
  }
  return entries as Array<[string, AnyAction]>;
}

/** redirect() do Next lança um erro cujo digest carrega o destino. */
function redirectTarget(error: unknown): string | null {
  const digest = (error as { digest?: string } | null)?.digest ?? '';
  return digest.startsWith('NEXT_REDIRECT') ? (digest.split(';')[2] ?? '') : null;
}

/** Um formulário "bem preenchido" o bastante para passar de qualquer validação de forma. */
function plausibleForm(): FormData {
  const form = new FormData();
  const id = randomUUID();
  for (const key of ['id', 'roomTypeId', 'ratePlanId', 'ruleId', 'holidayId']) form.set(key, id);
  form.set('name', 'Teste');
  form.set('basePrice', '250,00');
  form.set('baseOccupancy', '2');
  form.set('maxOccupancy', '3');
  form.set('amount', '320,00');
  form.set('kind', 'WEEKEND');
  form.set('date', '2030-01-10');
  form.set('active', 'false');
  form.set('policy', 'FLEXIBLE');
  return form;
}

describe.each(Object.keys(MODULES) as Array<keyof typeof MODULES>)('%s/actions.ts', (name) => {
  const PASSWORD = 'senha-super-segura';
  const tag = randomUUID().slice(0, 8);
  const slug = `actions-auth-${name}-${tag}`;
  let owner: pg.Client;
  let frontDeskHeaders: Headers;
  let auditBefore: number;

  beforeAll(async () => {
    owner = new pg.Client(ownerUrl());
    await owner.connect();
    const { tenantId } = await registerHotel({
      ownerName: 'Helena Prado',
      email: `actions-auth-${name}-${tag}@example.com`,
      password: PASSWORD,
      hotelName: `Pousada ${tag}`,
      slug,
    });
    const email = `actions-auth-fd-${name}-${tag}@example.com`;
    const res = await getAuth().api.signUpEmail({
      body: { name: 'Recepção', email, password: PASSWORD },
    });
    await owner.query(
      `insert into member (id, organization_id, user_id, role, created_at)
       values (gen_random_uuid(), $1, $2, 'front_desk', now())`,
      [tenantId, res.user.id],
    );
    frontDeskHeaders = await signInHeaders(email, PASSWORD);
    const { rows } = await owner.query<{ n: number }>(
      'select count(*)::int as n from audit_log where tenant_id = $1',
      [tenantId],
    );
    auditBefore = rows[0]!.n;
  });

  afterAll(async () => {
    await deleteTenantBySlugAsOwner(owner, slug);
    await owner.query(`delete from "user" where email like $1`, [`actions-auth-%-${tag}@%`]);
    await owner.end();
    await db.$disconnect();
  });

  it('exporta ao menos uma action', async () => {
    expect((await actionsOf(name)).length).toBeGreaterThan(0);
  });

  it('sem sessão, toda action recusa (redirect para /entrar ou UnauthorizedError)', async () => {
    requestHeaders = new Headers();
    for (const [key, action] of await actionsOf(name)) {
      let outcome: unknown;
      try {
        outcome = await action(slug, null, plausibleForm());
      } catch (error) {
        if (error instanceof UnauthorizedError) continue;
        const target = redirectTarget(error);
        expect(target, `${key}: lançou algo que não é recusa`).not.toBeNull();
        expect(target!.startsWith('/entrar'), `${key}: redirect para ${target}`).toBe(true);
        continue;
      }
      throw new Error(`${key} não recusou sem sessão: ${JSON.stringify(outcome)}`);
    }
  });

  it('papel sem settings.manage recebe recusa e nada é gravado', async () => {
    requestHeaders = frontDeskHeaders;
    for (const [key, action] of await actionsOf(name)) {
      const result = await action(slug, null, plausibleForm());
      expect(result, key).toMatchObject({
        ok: false,
        error: 'Você não tem permissão para mudar quartos e tarifas.',
      });
    }
    const { rows } = await owner.query<{ n: number }>(
      `select count(*)::int as n from audit_log a join organization o on o.id = a.tenant_id
        where o.slug = $1`,
      [slug],
    );
    expect(rows[0]!.n).toBe(auditBefore);
  });
});
