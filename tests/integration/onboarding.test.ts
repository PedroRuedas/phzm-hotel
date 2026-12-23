import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

let requestHeaders = new Headers();
vi.mock('next/headers', () => ({ headers: async () => requestHeaders }));

import { dismissOnboardingAction } from '@/app/(app)/[tenantSlug]/(hoje)/actions';
import { dismissOnboarding, getOnboarding } from '@/modules/onboarding/checklist';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import type { Role } from '@/server/auth/permissions';
import { db } from '@/server/db/client';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner, createRoomTypeAsOwner, deleteTenantAsOwner } from '../setup/factories';

const PASSWORD = 'senha-super-segura';
const NO_PERMISSION = 'Só o dono ou o gerente podem mexer nos primeiros passos.';

let owner: pg.Client;
const tenantIds: string[] = [];

async function hotel(tag: string) {
  const suffix = `onb-${tag}-${randomUUID().slice(0, 6)}`;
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

/** A linha de configurações nasce sob demanda: garante que exista e aplica o `set`. */
async function settings(tenantId: string, set: string) {
  await owner.query(
    `insert into tenant_settings (tenant_id, updated_at) values ($1, now())
     on conflict (tenant_id) do nothing`,
    [tenantId],
  );
  await owner.query(`update tenant_settings set ${set} where tenant_id = $1`, [tenantId]);
}

async function itemDone(headers: Headers, slug: string) {
  const o = await getOnboarding(headers, slug);
  return Object.fromEntries(o.items.map((i) => [i.key, i.done])) as Record<string, boolean>;
}

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterAll(async () => {
  for (const id of tenantIds) await deleteTenantAsOwner(owner, id);
  await owner.query(`delete from "user" where email like '%-onb-%'`);
  await owner.end();
  await db.$disconnect();
});

describe('Primeiros passos', () => {
  it('hotel recém-cadastrado: 0 de 4 e visível, com o link da vitrine', async () => {
    const h = await hotel('novo');
    const o = await getOnboarding(h.ownerHeaders, h.slug);
    expect(o.requiredDone).toBe(0);
    expect(o.requiredTotal).toBe(4);
    expect(o.visible).toBe(true);
    expect(o.items.map((i) => i.key)).toEqual([
      'contact',
      'rooms',
      'payments',
      'storefront',
      'calendars',
    ]);
    expect(o.items.find((i) => i.key === 'calendars')).toMatchObject({
      optional: true,
      href: `/${h.slug}/quartos`,
    });
    expect(o.storefrontUrl).toMatch(new RegExp(`/reservar/${h.slug}$`));
  });

  it('quartos: precisa de tipo com preço > 0 e quarto ativo', async () => {
    const h = await hotel('rooms');
    const type = await createRoomTypeAsOwner(owner, h.tenantId, { basePrice: 0 });
    await createRoomAsOwner(owner, h.tenantId, type.id);
    expect((await itemDone(h.ownerHeaders, h.slug)).rooms).toBe(false);
    await owner.query(`update room_type set base_price = 20000 where id = $1`, [type.id]);
    await owner.query(`update room set active = false where room_type_id = $1`, [type.id]);
    expect((await itemDone(h.ownerHeaders, h.slug)).rooms).toBe(false);
    await owner.query(`update room set active = true where room_type_id = $1`, [type.id]);
    expect((await itemDone(h.ownerHeaders, h.slug)).rooms).toBe(true);
  });

  it('recebimento: chave Pix ou Mercado Pago conectado', async () => {
    const h = await hotel('pay');
    expect((await itemDone(h.ownerHeaders, h.slug)).payments).toBe(false);
    await settings(h.tenantId, `pix_key = 'a@b.com', pix_key_type = null`);
    expect((await itemDone(h.ownerHeaders, h.slug)).payments).toBe(false);
    await settings(h.tenantId, `pix_key = 'a@b.com', pix_key_type = 'EMAIL'`);
    expect((await itemDone(h.ownerHeaders, h.slug)).payments).toBe(true);
    await settings(h.tenantId, `pix_key = null, pix_key_type = null`);
    expect((await itemDone(h.ownerHeaders, h.slug)).payments).toBe(false);
    await owner.query(
      `insert into mp_connection (tenant_id, mp_user_id, live_mode, access_token_enc, expires_at,
         status, connected_by_user_id, updated_at)
       values ($1, '1', false, 'x', now() + interval '1 day', 'CONNECTED', 'u', now())`,
      [h.tenantId],
    );
    expect((await itemDone(h.ownerHeaders, h.slug)).payments).toBe(true);
    await owner.query(`update mp_connection set status = 'DISCONNECTED' where tenant_id = $1`, [
      h.tenantId,
    ]);
    expect((await itemDone(h.ownerHeaders, h.slug)).payments).toBe(false);
  });

  it('contato: endereço e WhatsApp; vitrine: publicBookingEnabled', async () => {
    const h = await hotel('contact');
    await settings(h.tenantId, `address_line = 'Rua A, 1'`);
    expect((await itemDone(h.ownerHeaders, h.slug)).contact).toBe(false);
    await settings(h.tenantId, `whatsapp_contact = '+5511999990000'`);
    expect((await itemDone(h.ownerHeaders, h.slug)).contact).toBe(true);
    expect((await itemDone(h.ownerHeaders, h.slug)).storefront).toBe(false);
    await settings(h.tenantId, `public_booking_enabled = true`);
    expect((await itemDone(h.ownerHeaders, h.slug)).storefront).toBe(true);
  });

  it('calendários: opcional, não conta no "N de 4"', async () => {
    const h = await hotel('ical');
    const type = await createRoomTypeAsOwner(owner, h.tenantId);
    await createRoomAsOwner(owner, h.tenantId, type.id, { name: 'A', active: false });
    expect(
      (await getOnboarding(h.ownerHeaders, h.slug)).items.find((i) => i.key === 'calendars')?.href,
    ).toBe(`/${h.slug}/quartos`);
    await createRoomAsOwner(owner, h.tenantId, type.id, { name: 'Z' });
    const room = await createRoomAsOwner(owner, h.tenantId, type.id, { name: 'B' });
    await owner.query(
      `insert into ical_feed (id, tenant_id, room_id, channel, url_enc, url_host, url_hash, created_by_user_id)
       values (gen_random_uuid(), $1, $2, 'BOOKING', 'x', 'h', 'hash', 'u')`,
      [h.tenantId, room.id],
    );
    try {
      const o = await getOnboarding(h.ownerHeaders, h.slug);
      expect(o.items.find((i) => i.key === 'calendars')).toMatchObject({
        done: true,
        href: `/${h.slug}/quartos/${room.id}/calendarios`,
      });
      expect(o.requiredDone).toBe(1); // só "quartos"
    } finally {
      // A limpeza padrão dos testes não conhece ical_feed.
      await owner.query(`delete from ical_feed where tenant_id = $1`, [h.tenantId]);
    }
  });

  it('com os 4 obrigatórios feitos, some', async () => {
    const h = await hotel('all');
    const type = await createRoomTypeAsOwner(owner, h.tenantId);
    await createRoomAsOwner(owner, h.tenantId, type.id);
    await settings(
      h.tenantId,
      `address_line = 'Rua A', whatsapp_contact = '+5511999990000', pix_key = 'k',
       pix_key_type = 'EMAIL', public_booking_enabled = true`,
    );
    const o = await getOnboarding(h.ownerHeaders, h.slug);
    expect(o.requiredDone).toBe(4);
    expect(o.visible).toBe(false);
  });

  it('Gerente vê os primeiros passos e esconde o cartão para todo o hotel', async () => {
    const h = await hotel('manager');
    const manager = await h.headersOf('manager');
    expect((await getOnboarding(manager, h.slug)).visible).toBe(true);
    await dismissOnboarding(manager, h.slug);
    expect((await getOnboarding(manager, h.slug)).visible).toBe(false);
    expect((await getOnboarding(h.ownerHeaders, h.slug)).visible).toBe(false);
    const { rows } = await owner.query(
      'select onboarding_dismissed_at from subscription where tenant_id = $1',
      [h.tenantId],
    );
    expect(rows[0]?.onboarding_dismissed_at).toBeInstanceOf(Date);
  });

  it('"Esconder" grava e some; a Recepção não vê e a action recusa', async () => {
    const h = await hotel('dismiss');
    const front = await h.headersOf('front_desk');
    expect((await getOnboarding(front, h.slug)).visible).toBe(false);

    requestHeaders = front;
    expect(await dismissOnboardingAction(h.slug, null, new FormData())).toMatchObject({
      ok: false,
      error: NO_PERMISSION,
    });
    expect((await getOnboarding(h.ownerHeaders, h.slug)).visible).toBe(true);

    requestHeaders = h.ownerHeaders;
    expect(await dismissOnboardingAction(h.slug, null, new FormData())).toMatchObject({ ok: true });
    expect((await getOnboarding(h.ownerHeaders, h.slug)).visible).toBe(false);
  });
});
