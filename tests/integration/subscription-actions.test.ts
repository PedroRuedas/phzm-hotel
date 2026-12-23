import { randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Antes do primeiro `sealSecret`: o documento da cobrança é cifrado com esta chave.
process.env.PAYMENTS_ENCRYPTION_KEY = randomBytes(32).toString('base64');

let requestHeaders = new Headers();
vi.mock('next/headers', () => ({ headers: async () => requestHeaders }));

import {
  createSubscriptionChargeAction,
  getSubscriptionChargeStatusAction,
  saveBillingDocumentAction,
} from '@/app/(app)/[tenantSlug]/assinatura/actions';
import { setPlatformMpForTests, type PlatformMp } from '@/modules/billing/platform-mp';
import { getSubscriptionView } from '@/modules/billing/subscription-view';
import { FakeMp } from '@/modules/payments/mp/fake-client';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { ForbiddenError } from '@/server/auth/errors';
import type { Role } from '@/server/auth/permissions';
import { db } from '@/server/db/client';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner, createRoomTypeAsOwner, deleteTenantAsOwner } from '../setup/factories';

const PASSWORD = 'senha-super-segura';
const CNPJ = '11.222.333/0001-81';
const CNPJ_DIGITS = '11222333000181';
const NO_BILLING = 'Só o dono do hotel pode gerenciar a assinatura.';

let owner: pg.Client;
let mp: FakeMp;
let platform: PlatformMp;
const tenantIds: string[] = [];

interface Hotel {
  tenantId: string;
  slug: string;
  ownerHeaders: Headers;
  headersOf(role: Role): Promise<Headers>;
}

async function hotel(tag: string): Promise<Hotel> {
  const suffix = `subact-${tag}-${randomUUID().slice(0, 6)}`;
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

function documentForm(document: string): FormData {
  const form = new FormData();
  form.set('document', document);
  return form;
}

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

beforeEach(() => {
  mp = new FakeMp({ idBase: 1_000_000_000 + Math.floor(Math.random() * 1_000_000_000) });
  platform = { client: mp, accessToken: 'AT-PLATAFORMA' };
  setPlatformMpForTests(platform);
});

afterAll(async () => {
  setPlatformMpForTests(undefined);
  for (const id of tenantIds) await deleteTenantAsOwner(owner, id);
  await owner.query(
    `delete from "user" where email like 'owner-subact-%' or email like '%-subact-%'`,
  );
  await owner.end();
  await db.$disconnect();
});

describe('actions da assinatura', () => {
  it('Gerente e Recepção são recusados ao gerar o Pix e ao salvar o documento', async () => {
    const h = await hotel('roles');
    for (const role of ['manager', 'front_desk'] as const) {
      requestHeaders = await h.headersOf(role);
      expect(
        await createSubscriptionChargeAction(h.slug, { plan: 'POUSADA', billingCycle: 'MONTHLY' }),
      ).toMatchObject({ ok: false, error: NO_BILLING });
      expect(await saveBillingDocumentAction(h.slug, null, documentForm(CNPJ))).toMatchObject({
        ok: false,
        error: NO_BILLING,
      });
    }
    const { rows } = await owner.query(`select 1 from subscription_payment where tenant_id = $1`, [
      h.tenantId,
    ]);
    expect(rows).toHaveLength(0);
  });

  it('sem documento a cobrança é recusada com a mensagem de pedir o documento', async () => {
    const h = await hotel('nodoc');
    requestHeaders = h.ownerHeaders;
    const result = await createSubscriptionChargeAction(h.slug, {
      plan: 'POUSADA',
      billingCycle: 'MONTHLY',
    });
    expect(result).toMatchObject({ ok: false });
    expect((result as { error: string }).error).toContain('CPF ou CNPJ');
  });

  it('informa que falta o usuário responsável se ele sumir após a autorização', async () => {
    const h = await hotel('owner-missing');
    requestHeaders = h.ownerHeaders;
    const user = vi.spyOn(db.user, 'findUnique').mockResolvedValueOnce(null);
    try {
      expect(
        await createSubscriptionChargeAction(h.slug, { plan: 'POUSADA', billingCycle: 'MONTHLY' }),
      ).toMatchObject({
        ok: false,
        error: 'Não encontramos o usuário responsável pela cobrança. Entre novamente na sua conta.',
      });
    } finally {
      user.mockRestore();
    }
    expect(mp.callsTo('createPix')).toHaveLength(0);
  });

  it('documento inválido é recusado; o válido é salvo sem devolver os números', async () => {
    const h = await hotel('doc');
    requestHeaders = h.ownerHeaders;
    expect(await saveBillingDocumentAction(h.slug, null, documentForm('123'))).toMatchObject({
      ok: false,
    });
    const saved = await saveBillingDocumentAction(h.slug, null, documentForm(CNPJ));
    expect(saved).toMatchObject({ ok: true });
    expect(JSON.stringify(saved)).not.toContain(CNPJ_DIGITS);
    const view = await getSubscriptionView(h.ownerHeaders, h.slug);
    expect(view).toMatchObject({ canManage: true, hasDocument: true, documentType: 'CNPJ' });
    expect(JSON.stringify(view)).not.toContain(CNPJ_DIGITS);
    const audit = await owner.query(
      `select metadata::text as m from audit_log where tenant_id = $1`,
      [h.tenantId],
    );
    expect(JSON.stringify(audit.rows)).not.toContain(CNPJ_DIGITS);
  });

  it('Dono com documento recebe o QR e o copia e cola; o status aprovado ativa o hotel', async () => {
    const h = await hotel('pay');
    requestHeaders = h.ownerHeaders;
    await saveBillingDocumentAction(h.slug, null, documentForm(CNPJ));
    const created = await createSubscriptionChargeAction(h.slug, {
      plan: 'POUSADA',
      billingCycle: 'MONTHLY',
    });
    expect(created).toMatchObject({
      ok: true,
      charge: { amount: 19900, status: 'PENDING' },
    });
    if (!created.ok) throw new Error('esperava ok');
    expect(created.charge.qrCode).toBeTruthy();
    expect(created.charge.qrCodeBase64).toBeTruthy();

    // Enquanto o MP não aprovou, continua PENDING.
    expect(await getSubscriptionChargeStatusAction(h.slug, created.charge.id)).toMatchObject({
      ok: true,
      status: 'PENDING',
    });

    const { rows } = await owner.query<{ provider_payment_id: string }>(
      `select provider_payment_id from subscription_payment where id = $1`,
      [created.charge.id],
    );
    mp.approve(rows[0]!.provider_payment_id);
    expect(await getSubscriptionChargeStatusAction(h.slug, created.charge.id)).toMatchObject({
      ok: true,
      status: 'APPROVED',
    });
    const tenant = await owner.query(`select status::text from tenant where id = $1`, [h.tenantId]);
    expect(tenant.rows[0]).toMatchObject({ status: 'ACTIVE' });

    const view = await getSubscriptionView(h.ownerHeaders, h.slug);
    expect(view.pending).toBeNull();
    expect(view.history).toHaveLength(1);
    expect(view.history[0]).toMatchObject({ status: 'APPROVED', amount: 19900 });
  });

  it('o status de uma cobrança de outro hotel é recusado', async () => {
    const a = await hotel('iso-a');
    const b = await hotel('iso-b');
    requestHeaders = a.ownerHeaders;
    await saveBillingDocumentAction(a.slug, null, documentForm(CNPJ));
    const created = await createSubscriptionChargeAction(a.slug, {
      plan: 'ESSENCIAL',
      billingCycle: 'YEARLY',
    });
    if (!created.ok) throw new Error('esperava ok');
    requestHeaders = b.ownerHeaders;
    expect(await getSubscriptionChargeStatusAction(b.slug, created.charge.id)).toMatchObject({
      ok: false,
    });
  });
});

describe('visão da página Assinatura', () => {
  it('Limpeza é recusada (a página vira 403)', async () => {
    const h = await hotel('hk');
    await expect(getSubscriptionView(await h.headersOf('housekeeping'), h.slug)).rejects.toThrow(
      ForbiddenError,
    );
  });

  it('Limpeza recebe ForbiddenError também quando o hotel está SUSPENDED', async () => {
    const h = await hotel('hk-suspended');
    const headers = await h.headersOf('housekeeping');
    await owner.query("update tenant set status = 'SUSPENDED' where id = $1", [h.tenantId]);
    await expect(getSubscriptionView(headers, h.slug)).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('Gerente e Recepção veem só o status, sem planos, histórico nem cobrança', async () => {
    const h = await hotel('ro');
    for (const role of ['manager', 'front_desk'] as const) {
      const view = await getSubscriptionView(await h.headersOf(role), h.slug);
      expect(view.canManage).toBe(false);
      expect(view.statusText).toMatch(/^Em teste até \d{2}\/\d{2}$/);
      expect(view.plans).toBeNull();
      expect(view.history).toEqual([]);
      expect(view.pending).toBeNull();
    }
  });

  it('Dono vê os planos com o recomendado pelo número de quartos ativos', async () => {
    const h = await hotel('rec');
    const type = await createRoomTypeAsOwner(owner, h.tenantId);
    for (let i = 0; i < 12; i++) {
      await createRoomAsOwner(owner, h.tenantId, type.id, { name: `Q${i + 1}` });
    }
    const view = await getSubscriptionView(h.ownerHeaders, h.slug);
    expect(view.activeRooms).toBe(12);
    expect(view.recommendedPlan).toBe('POUSADA');
    expect(view.plans?.map((p) => p.key)).toEqual(['ESSENCIAL', 'POUSADA', 'HOTEL']);
    expect(view.plans?.find((p) => p.key === 'POUSADA')).toMatchObject({
      rooms: 25,
      monthly: 19900,
      yearly: 199000,
    });
    expect(view.mode).toBe('automatic');
  });

  it('preço de fundador aparece com 50% de desconto', async () => {
    const h = await hotel('fund');
    await owner.query(
      `insert into subscription (tenant_id, founder_discount, updated_at) values ($1, true, now())
       on conflict (tenant_id) do update set founder_discount = true`,
      [h.tenantId],
    );
    const view = await getSubscriptionView(h.ownerHeaders, h.slug);
    expect(view.founderDiscount).toBe(true);
    expect(view.plans?.find((p) => p.key === 'ESSENCIAL')).toMatchObject({
      monthly: 4950,
      yearly: 49500,
    });
  });

  it('sem MP da plataforma o modo é manual, com a chave Pix e o contato do ambiente', async () => {
    const h = await hotel('manual');
    setPlatformMpForTests(null);
    vi.stubEnv('PLATFORM_PIX_KEY', 'pix@phzm.example');
    vi.stubEnv('PLATFORM_CONTACT', 'contato@phzm.example');
    try {
      const view = await getSubscriptionView(h.ownerHeaders, h.slug);
      expect(view.mode).toBe('manual');
      expect(view.manual).toEqual({ pixKey: 'pix@phzm.example', contact: 'contato@phzm.example' });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
