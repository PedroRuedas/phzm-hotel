import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ZodError } from 'zod';

import {
  SETTINGS_DEFAULTS,
  getSettings,
  getTenantSettings,
  updateTenantSettings,
} from '@/modules/settings/settings';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { ForbiddenError } from '@/server/auth/errors';
import { db } from '@/server/db/client';
import { withTenant } from '@/server/db/tenant';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';

const PASSWORD = 'senha-super-segura';
let owner: pg.Client;

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterAll(async () => {
  await owner.end();
  await db.$disconnect();
});

// Slugs `config-*`: o banco de teste é compartilhado entre os arquivos.
async function hotel(tag: string) {
  const email = `config-${tag}@example.com`;
  const slug = `hotel-config-${tag}`;
  const result = await registerHotel({
    ownerName: 'Maria Souza',
    email,
    password: PASSWORD,
    hotelName: `Hotel config ${tag}`,
    slug,
  });
  return { ...result, slug, headers: await signInHeaders(email, PASSWORD) };
}

async function member(tag: string, tenantId: string, role: string) {
  const email = `config-${tag}@example.com`;
  const res = await getAuth().api.signUpEmail({ body: { name: tag, email, password: PASSWORD } });
  await owner.query(
    `insert into member (id, organization_id, user_id, role, created_at) values (gen_random_uuid(), $1, $2, $3, now())`,
    [tenantId, res.user.id, role],
  );
  return signInHeaders(email, PASSWORD);
}

describe('settings', () => {
  it('sem linha, mostra os padrões e não grava nada', async () => {
    const h = await hotel('padroes');
    const view = await getTenantSettings(h.headers, h.slug);
    expect(view).toEqual(SETTINGS_DEFAULTS);
    expect(view).toMatchObject({
      depositType: 'PCT',
      depositValue: 30,
      siteHoldMinutes: 30,
      deskHoldHours: 24,
      noShowCutoffTime: '18:00',
      publicBookingEnabled: false,
      pixKey: null,
    });
    const { rows } = await owner.query('select 1 from tenant_settings where tenant_id = $1', [
      h.tenantId,
    ]);
    expect(rows).toHaveLength(0);
    expect(await withTenant(h.tenantId, (tx) => getSettings(tx, h.tenantId))).toEqual(
      SETTINGS_DEFAULTS,
    );
  });

  it('atualização parcial preserva os outros campos', async () => {
    const h = await hotel('parcial');
    await updateTenantSettings(h.headers, h.slug, {
      pixKey: 'pix@pousada.com',
      pixKeyType: 'EMAIL',
      pixHolderName: 'Pousada Ltda',
      publicBookingEnabled: true,
    });
    await updateTenantSettings(h.headers, h.slug, { siteHoldMinutes: 45 });
    const view = await getTenantSettings(h.headers, h.slug);
    expect(view).toMatchObject({
      siteHoldMinutes: 45,
      pixKey: 'pix@pousada.com',
      pixKeyType: 'EMAIL',
      pixHolderName: 'Pousada Ltda',
      publicBookingEnabled: true,
      depositType: 'PCT',
      depositValue: 30,
      deskHoldHours: 24,
      noShowCutoffTime: '18:00',
    });
  });

  it('limpa um campo opcional com null', async () => {
    const h = await hotel('limpar');
    await updateTenantSettings(h.headers, h.slug, { pixKey: 'a@b.com', pixKeyType: 'EMAIL' });
    await updateTenantSettings(h.headers, h.slug, { pixKey: null, pixKeyType: null });
    expect(await getTenantSettings(h.headers, h.slug)).toMatchObject({
      pixKey: null,
      pixKeyType: null,
    });
  });

  it('recusa valores inválidos', async () => {
    const h = await hotel('invalido');
    await expect(
      updateTenantSettings(h.headers, h.slug, { depositType: 'PCT', depositValue: 101 }),
    ).rejects.toBeInstanceOf(ZodError);
    await expect(
      updateTenantSettings(h.headers, h.slug, { siteHoldMinutes: 9 }),
    ).rejects.toBeInstanceOf(ZodError);
    await expect(
      updateTenantSettings(h.headers, h.slug, { deskHoldHours: 169 }),
    ).rejects.toBeInstanceOf(ZodError);
    await expect(
      updateTenantSettings(h.headers, h.slug, { noShowCutoffTime: '25:00' }),
    ).rejects.toBeInstanceOf(ZodError);
    await expect(
      updateTenantSettings(h.headers, h.slug, { whatsappContact: '11999990000' }),
    ).rejects.toBeInstanceOf(ZodError);
  });

  it('a Recepção recebe ForbiddenError', async () => {
    const h = await hotel('recepcao');
    const front = await member('recepcao-fd', h.tenantId, 'front_desk');
    await expect(getTenantSettings(front, h.slug)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(
      updateTenantSettings(front, h.slug, { siteHoldMinutes: 60 }),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('o audit lista as chaves alteradas e nunca a chave Pix', async () => {
    const h = await hotel('audit');
    await updateTenantSettings(h.headers, h.slug, {
      pixKey: 'segredo-pix-12345',
      pixKeyType: 'RANDOM',
      deskHoldHours: 48,
    });
    const { rows } = await owner.query<{ metadata: { fields: string[] }; entity: string }>(
      `select metadata, entity from audit_log where tenant_id = $1 and action = 'settings.updated'`,
      [h.tenantId],
    );
    expect(rows).toHaveLength(1);
    expect([...rows[0]!.metadata.fields].sort()).toEqual(['deskHoldHours', 'pixKey', 'pixKeyType']);
    expect(JSON.stringify(rows[0])).not.toContain('segredo-pix-12345');
  });

  it('o CHECK do banco recusa PCT 101 (insert cru pela conexão owner)', async () => {
    const h = await hotel('check');
    await expect(
      owner.query(
        `insert into tenant_settings (tenant_id, deposit_type, deposit_value, updated_at) values ($1, 'PCT', 101, now())`,
        [h.tenantId],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      owner.query(
        `insert into tenant_settings (tenant_id, site_hold_minutes, updated_at) values ($1, 9, now())`,
        [h.tenantId],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      owner.query(
        `insert into tenant_settings (tenant_id, desk_hold_hours, updated_at) values ($1, 0, now())`,
        [h.tenantId],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      owner.query(
        `insert into tenant_settings (tenant_id, deposit_type, deposit_value, updated_at) values ($1, 'FIXED', -1, now())`,
        [h.tenantId],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('isolamento: o hotel B não lê as configurações de A', async () => {
    const a = await hotel('iso-a');
    const b = await hotel('iso-b');
    await updateTenantSettings(a.headers, a.slug, { pixKey: 'a@a.com', pixKeyType: 'EMAIL' });
    // Pelo serviço, B só enxerga os próprios padrões.
    expect((await getTenantSettings(b.headers, b.slug)).pixKey).toBeNull();
    // Na raiz do banco, a RLS esconde a linha de A no contexto de B.
    const rows = await withTenant(
      b.tenantId,
      (tx) => tx.$queryRaw<Array<{ tenant_id: string }>>`select tenant_id from tenant_settings`,
    );
    expect(rows).toEqual([]);
    // E a sessão de B não alcança o slug de A.
    await expect(getTenantSettings(b.headers, a.slug)).rejects.toThrow();
  });
});
