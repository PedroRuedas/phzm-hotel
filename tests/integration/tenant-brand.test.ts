import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

let requestHeaders = new Headers();
vi.mock('next/headers', () => ({ headers: async () => requestHeaders }));

import { setTenantBrand, TenantNotFoundError, UnknownBrandError } from '@/modules/tenants/brand';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { db } from '@/server/db/client';
import { getTenantContext } from '@/server/tenant-context';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { deleteTenantBySlugAsOwner } from '../setup/factories';

const PASSWORD = 'senha-super-segura';

describe('marca por hotel (tenant.brand_key)', () => {
  const tag = randomUUID().slice(0, 8);
  const slug = `marca-${tag}`;
  const email = `marca-${tag}@example.com`;
  let owner: pg.Client;
  let tenantId: string;

  const rawBrandKey = async (): Promise<string | null> =>
    (
      await owner.query<{ brand_key: string | null }>(
        'select brand_key from tenant where id = $1',
        [tenantId],
      )
    ).rows[0]!.brand_key;

  const brandAudits = async () =>
    (
      await owner.query<{
        metadata: { previous: string | null; current: string | null };
        actor_user_id: string | null;
      }>(
        `select metadata, actor_user_id from audit_log
         where tenant_id = $1 and action = 'tenant.brand_changed' order by created_at`,
        [tenantId],
      )
    ).rows;

  beforeAll(async () => {
    owner = new pg.Client(ownerUrl());
    await owner.connect();
    ({ tenantId } = await registerHotel({
      acceptTerms: true,
      ownerName: 'Helena Prado',
      email,
      password: PASSWORD,
      hotelName: `Pousada ${tag}`,
      slug,
    }));
    requestHeaders = await signInHeaders(email, PASSWORD);
  });

  beforeEach(async () => {
    await owner.query('update tenant set brand_key = null where id = $1', [tenantId]);
    // O owner pode apagar o log (a app não); isola cada teste do audit dos anteriores.
    await owner.query(
      `delete from audit_log where tenant_id = $1 and action = 'tenant.brand_changed'`,
      [tenantId],
    );
  });

  afterAll(async () => {
    await deleteTenantBySlugAsOwner(owner, slug);
    await owner.query('delete from "user" where email = $1', [email]);
    await owner.end();
    await db.$disconnect();
  });

  it('grava a chave e o contexto do hotel devolve a marca', async () => {
    const result = await setTenantBrand(owner, { tenantSlug: slug, brandKey: 'hotel-lider' });
    expect(result).toEqual({ previous: null, current: 'hotel-lider' });
    expect(await rawBrandKey()).toBe('hotel-lider');
    const ctx = await getTenantContext(slug);
    expect(ctx.brand?.key).toBe('hotel-lider');
  });

  it('null volta ao padrão (brand null)', async () => {
    await setTenantBrand(owner, { tenantSlug: slug, brandKey: 'hotel-lider' });
    const result = await setTenantBrand(owner, { tenantSlug: slug, brandKey: null });
    expect(result).toEqual({ previous: 'hotel-lider', current: null });
    expect(await rawBrandKey()).toBeNull();
    expect((await getTenantContext(slug)).brand).toBeNull();
  });

  it('recusa chave desconhecida e não muda nada', async () => {
    await expect(
      setTenantBrand(owner, { tenantSlug: slug, brandKey: 'nao-existe' }),
    ).rejects.toBeInstanceOf(UnknownBrandError);
    await expect(
      setTenantBrand(owner, { tenantSlug: slug, brandKey: 'nao-existe' }),
    ).rejects.toThrow(/Marca desconhecida: nao-existe\. Disponíveis: .*hotel-lider/);
    expect(await rawBrandKey()).toBeNull();
    expect(await brandAudits()).toHaveLength(0);
  });

  it('recusa slug inexistente', async () => {
    await expect(
      setTenantBrand(owner, { tenantSlug: `nao-existe-${tag}`, brandKey: 'hotel-lider' }),
    ).rejects.toBeInstanceOf(TenantNotFoundError);
  });

  it('grava audit tenant.brand_changed com previous/current e ator nulo', async () => {
    await setTenantBrand(owner, { tenantSlug: slug, brandKey: 'hotel-lider' });
    await setTenantBrand(owner, { tenantSlug: slug, brandKey: null });
    const rows = await brandAudits();
    expect(rows.map((r) => r.metadata)).toEqual([
      { previous: null, current: 'hotel-lider' },
      { previous: 'hotel-lider', current: null },
    ]);
    expect(rows.every((r) => r.actor_user_id === null)).toBe(true);
  });

  it('brand_key crua fora do registro: brand null, sem erro', async () => {
    await owner.query(`update tenant set brand_key = 'marca-removida' where id = $1`, [tenantId]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect((await getTenantContext(slug)).brand).toBeNull();
    } finally {
      warn.mockRestore();
    }
  });

  it('hasCard: AUTHORIZED ou PAUSED (mesma regra do e-mail de atraso)', async () => {
    const cases = [
      ['AUTHORIZED', true],
      ['PAUSED', true],
      ['PENDING', false],
      ['CANCELLED', false],
    ] as const;
    try {
      for (const [status, expected] of cases) {
        const { rows } = await owner.query<{ id: string }>(
          `insert into card_preapproval
             (id, tenant_id, preapproval_id, status, card_plan, card_cycle, card_amount,
              start_date, created_at)
           values (gen_random_uuid(), $1, $2, $3::card_subscription_status, 'POUSADA',
                   'MONTHLY', 19900, now(), now())
           returning id`,
          [tenantId, `pre-${tag}-${status}`, status],
        );
        await owner.query('update subscription set card_preapproval_id = $2 where tenant_id = $1', [
          tenantId,
          rows[0]!.id,
        ]);
        expect((await getTenantContext(slug)).tenant.hasCard, status).toBe(expected);
      }
    } finally {
      await owner.query('update subscription set card_preapproval_id = null where tenant_id = $1', [
        tenantId,
      ]);
      await owner.query('delete from card_preapproval where tenant_id = $1', [tenantId]);
    }
  });
});
