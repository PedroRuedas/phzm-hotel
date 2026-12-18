import { randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ZodError } from 'zod';

let requestHeaders = new Headers();
vi.mock('next/headers', () => ({ headers: async () => requestHeaders }));

import { submitPrecheckinAction } from '@/app/pre-checkin/[token]/actions';
import { createRoomType } from '@/modules/inventory/inventory';
import {
  PRECHECKIN_ALREADY_SUBMITTED,
  PRECHECKIN_CONSENT_VERSION,
  PrecheckinClosedError,
  findPrecheckin,
  issuePrecheckinLink,
  precheckinTokenHash,
  submitPrecheckin,
} from '@/modules/guests/precheckin';
import { createDeskReservation } from '@/modules/reservations/desk';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { ForbiddenError, NotFoundError } from '@/server/auth/errors';
import { db } from '@/server/db/client';
import { RateLimitedError } from '@/server/security/rate-limit';
import { openSecret } from '@/server/security/secrets';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner, deleteTenantAsOwner } from '../setup/factories';

process.env.PAYMENTS_ENCRYPTION_KEY = randomBytes(32).toString('base64');

const PASSWORD = 'senha-super-segura';
/** Antes da chegada (2034-02-10); a saída é 2034-02-12. */
const NOW = new Date('2034-02-01T15:00:00Z');
let owner: pg.Client;
const tenants: string[] = [];

interface Hotel {
  tenantId: string;
  slug: string;
  headers: Headers;
  desk: Headers;
  cleaning: Headers;
  roomTypeId: string;
  ratePlanId: string;
}

async function member(tenantId: string, tag: string, role: string): Promise<Headers> {
  const email = `${tag}@example.com`;
  const res = await getAuth().api.signUpEmail({ body: { name: tag, email, password: PASSWORD } });
  await owner.query(
    `insert into member (id, organization_id, user_id, role, created_at)
     values (gen_random_uuid(), $1, $2, $3, now())`,
    [tenantId, res.user.id, role],
  );
  return signInHeaders(email, PASSWORD);
}

async function hotel(tag: string): Promise<Hotel> {
  const suffix = `pck-${tag}-${randomUUID().slice(0, 6)}`;
  const email = `${suffix}@example.com`;
  const slug = `hotel-${suffix}`;
  const reg = await registerHotel({
    acceptTerms: true,
    ownerName: 'Maria Souza',
    email,
    password: PASSWORD,
    hotelName: `Hotel ${suffix}`,
    slug,
  });
  tenants.push(reg.tenantId);
  const headers = await signInHeaders(email, PASSWORD);
  const type = await createRoomType(headers, slug, {
    name: 'Standard',
    baseOccupancy: 2,
    maxOccupancy: 3,
    basePrice: 25000,
  });
  const { rows } = await owner.query<{ id: string }>(
    'select id from rate_plan where room_type_id = $1',
    [type.id],
  );
  return {
    tenantId: reg.tenantId,
    slug,
    headers,
    desk: await member(reg.tenantId, `${suffix}-recepcao`, 'front_desk'),
    cleaning: await member(reg.tenantId, `${suffix}-limpeza`, 'housekeeping'),
    roomTypeId: type.id,
    ratePlanId: rows[0]!.id,
  };
}

async function reservation(h: Hotel, phone?: string, email?: string) {
  const roomId = (await createRoomAsOwner(owner, h.tenantId, h.roomTypeId)).id;
  return createDeskReservation(h.headers, h.slug, {
    guest: { name: 'Carlos Pereira', ...(phone ? { phone } : {}), ...(email ? { email } : {}) },
    stays: [
      {
        roomId,
        ratePlanId: h.ratePlanId,
        checkIn: '2034-02-10',
        checkOut: '2034-02-12',
        adults: 1,
      },
    ],
  });
}

const tokenOf = (url: string) => /\/pre-checkin\/([^/?#]+)$/.exec(url)![1]!;
const ip = () => `10.77.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;

const CPF = '529.982.247-25';

/** Ficha completa de um adulto brasileiro. */
const full = {
  name: 'Carlos Pereira da Silva',
  phone: '+5511987654321',
  email: 'carlos.pereira@example.com',
  nationalityType: 'BRASILEIRO',
  nationalityCountry: 'BR',
  residenceCountry: 'BR',
  gender: 'MASCULINO',
  birthDate: '1985-03-20',
  cpf: CPF,
  zipCode: '01310-100',
  street: 'Avenida Paulista',
  number: '1000',
  district: 'Bela Vista',
  cityCode: '3550308',
  cityName: 'São Paulo',
  state: 'SP',
  travelReason: 'LAZER',
  transportMode: 'AVIAO',
};

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterAll(async () => {
  for (const id of tenants) await deleteTenantAsOwner(owner, id);
  await owner.query(`delete from rate_limit_hit where key like 'precheckin:%'`);
  await owner.end();
  await db.$disconnect();
});

describe('pré-check-in por link', () => {
  it('emite o link: só o hash no banco, validade até o fim do dia seguinte à saída', async () => {
    const h = await hotel('issue');
    const { reservationId } = await reservation(h, '+5511987654321');
    const link = await issuePrecheckinLink(h.desk, h.slug, { reservationId }, NOW);
    expect(link.url).toMatch(/\/pre-checkin\/[A-Za-z0-9_-]{43}$/);
    expect(link.whatsappUrl).toMatch(/^https:\/\/wa\.me\/5511987654321\?text=/);
    expect(decodeURIComponent(link.whatsappUrl!.split('text=')[1]!)).toContain(link.url);

    const token = tokenOf(link.url);
    const { rows } = await owner.query<{ token_hash: string; expires_at: Date }>(
      'select token_hash, expires_at from pre_checkin where reservation_id = $1',
      [reservationId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.token_hash).toBe(precheckinTokenHash(token));
    expect(rows[0]!.token_hash).not.toContain(token);
    // Saída 2034-02-12 + 1 dia, até o fim do dia em São Paulo (UTC-3).
    expect(rows[0]!.expires_at.toISOString()).toBe('2034-02-14T03:00:00.000Z');
  });

  it('sem telefone, não há link de WhatsApp', async () => {
    const h = await hotel('nophone');
    const { reservationId } = await reservation(h);
    const link = await issuePrecheckinLink(h.desk, h.slug, { reservationId }, NOW);
    expect(link.whatsappUrl).toBeNull();
  });

  it('a limpeza não emite link', async () => {
    const h = await hotel('perm');
    const { reservationId } = await reservation(h);
    await expect(
      issuePrecheckinLink(h.cleaning, h.slug, { reservationId }, NOW),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('o token do hotel A só acha a reserva do hotel A', async () => {
    const a = await hotel('a');
    const b = await hotel('b');
    const ra = await reservation(a);
    await reservation(b);
    const token = tokenOf((await issuePrecheckinLink(a.desk, a.slug, ra, NOW)).url);
    const found = await findPrecheckin(token, NOW);
    expect(found).not.toBeNull();
    expect(found!.tenantId).toBe(a.tenantId);
    expect(found!.reservationId).toBe(ra.reservationId);
    expect(found!.code).toBe(ra.code);
    expect(found!.checkIn).toBe('2034-02-10');
    expect(found!.checkOut).toBe('2034-02-12');
    expect(found!.submitted).toBe(false);
    // Outro hotel não aparece em nada.
    expect(found!.hotelName).not.toContain(b.slug);
    // Emitir link de reserva de outro hotel: 404.
    await expect(issuePrecheckinLink(b.desk, b.slug, ra, NOW)).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  it('desconhecido e vencido dão o mesmo null', async () => {
    const h = await hotel('exp');
    const r = await reservation(h);
    const token = tokenOf((await issuePrecheckinLink(h.desk, h.slug, r, NOW)).url);
    expect(await findPrecheckin(randomBytes(32).toString('base64url'), NOW)).toBeNull();
    expect(await findPrecheckin('curto', NOW)).toBeNull();
    expect(await findPrecheckin(token, new Date('2034-02-14T02:59:59Z'))).not.toBeNull();
    expect(await findPrecheckin(token, new Date('2034-02-14T03:00:00Z'))).toBeNull();
    await expect(
      submitPrecheckin(token, full, true, ip(), new Date('2034-02-15T00:00:00Z')),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it('envio grava a ficha selada, marca recebido e audita só nomes de campos; o segundo é recusado', async () => {
    const h = await hotel('submit');
    const r = await reservation(h);
    const token = tokenOf((await issuePrecheckinLink(h.desk, h.slug, r, NOW)).url);

    const result = await submitPrecheckin(token, full, true, ip(), NOW);
    expect(result.fields).toEqual(expect.arrayContaining(['name', 'cpf', 'travelReason']));

    const { rows } = await owner.query<{
      name: string;
      cpf_enc: string;
      submitted_at: Date | null;
      consent_version: string | null;
    }>(
      `select g.name, g.cpf_enc, p.submitted_at, p.consent_version
         from reservation r join guest g on g.id = r.guest_id
         join pre_checkin p on p.reservation_id = r.id
        where r.id = $1`,
      [r.reservationId],
    );
    expect(rows[0]!.name).toBe(full.name);
    expect(rows[0]!.cpf_enc).not.toContain('52998224725');
    expect(openSecret(rows[0]!.cpf_enc)).toBe('52998224725');
    expect(rows[0]!.submitted_at?.toISOString()).toBe(NOW.toISOString());
    expect(rows[0]!.consent_version).toBe(PRECHECKIN_CONSENT_VERSION);

    const audit = await owner.query<{ actor_user_id: string | null; metadata: object }>(
      `select actor_user_id, metadata from audit_log
        where tenant_id = $1 and action = 'guest.precheckin_submitted'`,
      [h.tenantId],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]!.actor_user_id).toBeNull();
    const serialized = JSON.stringify(audit.rows[0]!.metadata);
    for (const value of [full.name, '52998224725', full.email, full.phone, full.street]) {
      expect(serialized).not.toContain(value);
    }

    expect((await findPrecheckin(token, NOW))!.submitted).toBe(true);
    await expect(submitPrecheckin(token, full, true, ip(), NOW)).rejects.toBeInstanceOf(
      PrecheckinClosedError,
    );
  });

  it('sem consentimento ou com ficha incompleta é recusado e nada é gravado', async () => {
    const h = await hotel('consent');
    const r = await reservation(h);
    const token = tokenOf((await issuePrecheckinLink(h.desk, h.slug, r, NOW)).url);

    await expect(submitPrecheckin(token, full, false, ip(), NOW)).rejects.toBeInstanceOf(ZodError);
    const noCpf = { ...full, cpf: undefined };
    const error = await submitPrecheckin(token, noCpf, true, ip(), NOW).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ZodError);
    expect((error as ZodError).issues.map((i) => i.path[0])).toContain('cpf');

    const { rows } = await owner.query<{ submitted_at: Date | null; cpf_enc: string | null }>(
      `select p.submitted_at, g.cpf_enc from pre_checkin p
         join reservation r on r.id = p.reservation_id join guest g on g.id = r.guest_id
        where p.reservation_id = $1`,
      [r.reservationId],
    );
    expect(rows[0]!.submitted_at).toBeNull();
    expect(rows[0]!.cpf_enc).toBeNull();
  });

  it('emitir de novo troca o token: o antigo deixa de valer', async () => {
    const h = await hotel('rotate');
    const r = await reservation(h);
    const first = tokenOf((await issuePrecheckinLink(h.desk, h.slug, r, NOW)).url);
    const second = tokenOf((await issuePrecheckinLink(h.desk, h.slug, r, NOW)).url);
    expect(second).not.toBe(first);
    expect(await findPrecheckin(first, NOW)).toBeNull();
    expect(await findPrecheckin(second, NOW)).not.toBeNull();
    await expect(submitPrecheckin(first, full, true, ip(), NOW)).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  it('a 11ª tentativa do mesmo IP em 10 minutos é barrada', async () => {
    const h = await hotel('rate');
    const r = await reservation(h);
    const token = tokenOf((await issuePrecheckinLink(h.desk, h.slug, r, NOW)).url);
    const sameIp = ip();
    // Tokens desconhecidos: só o limite por IP conta (cada token novo tem a própria cota).
    for (let i = 0; i < 10; i++) {
      await expect(
        submitPrecheckin(randomBytes(32).toString('base64url'), full, true, sameIp, NOW),
      ).rejects.toBeInstanceOf(NotFoundError);
    }
    await expect(submitPrecheckin(token, full, true, sameIp, NOW)).rejects.toBeInstanceOf(
      RateLimitedError,
    );
    // Outro IP ainda passa.
    await submitPrecheckin(token, full, true, ip(), NOW);
  });

  it('o 6º envio com o mesmo token em 10 minutos é barrado', async () => {
    const h = await hotel('ratetoken');
    const r = await reservation(h);
    const token = tokenOf((await issuePrecheckinLink(h.desk, h.slug, r, NOW)).url);
    for (let i = 0; i < 5; i++) {
      await expect(submitPrecheckin(token, full, false, ip(), NOW)).rejects.toBeInstanceOf(
        ZodError,
      );
    }
    await expect(submitPrecheckin(token, full, true, ip(), NOW)).rejects.toBeInstanceOf(
      RateLimitedError,
    );
  });

  it('a action pública traduz os erros para o hóspede, em português', async () => {
    const h = await hotel('action');
    const r = await reservation(h);
    const token = tokenOf((await issuePrecheckinLink(h.desk, h.slug, r, NOW)).url);
    requestHeaders = new Headers({ 'x-real-ip': ip() });
    const form = () => {
      const f = new FormData();
      for (const [key, value] of Object.entries(full)) f.set(key, value);
      f.set('phone', '(11) 98765-4321');
      return f;
    };

    const noConsent = await submitPrecheckinAction(token, null, form());
    expect(noConsent.ok).toBe(false);
    expect(!noConsent.ok && noConsent.fieldErrors?.consent).toMatch(/confirme/);

    const missing = form();
    missing.delete('cpf');
    missing.set('consent', 'on');
    const incomplete = await submitPrecheckinAction(token, null, missing);
    expect(!incomplete.ok && incomplete.fieldErrors?.cpf).toBe('Preencha: CPF.');

    const unknown = await submitPrecheckinAction(
      randomBytes(32).toString('base64url'),
      null,
      (() => {
        const f = form();
        f.set('consent', 'on');
        return f;
      })(),
    );
    expect(!unknown.ok && unknown.error).toMatch(/não vale mais/);

    const okForm = form();
    okForm.set('consent', 'on');
    const sent = await submitPrecheckinAction(token, null, okForm);
    expect(sent.ok).toBe(true);
    const again = await submitPrecheckinAction(token, null, okForm);
    expect(!again.ok && again.error).toMatch(/Recebemos sua ficha/);
  });

  it('telefone ou e-mail em branco no link mantém o contato da reserva', async () => {
    const h = await hotel('contact');
    const BOOKED_PHONE = '+5521912345678';
    const BOOKED_EMAIL = 'reserva@example.com';
    const contact = async (reservationId: string) =>
      (
        await owner.query<{ phone: string | null; email: string | null }>(
          `select g.phone, g.email from reservation r join guest g on g.id = r.guest_id
            where r.id = $1`,
          [reservationId],
        )
      ).rows[0]!;

    // Só o telefone: o e-mail da reserva fica.
    const a = await reservation(h, BOOKED_PHONE, BOOKED_EMAIL);
    const ta = tokenOf((await issuePrecheckinLink(h.desk, h.slug, a, NOW)).url);
    await submitPrecheckin(ta, { ...full, email: '' }, true, ip(), NOW);
    expect(await contact(a.reservationId)).toEqual({ phone: full.phone, email: BOOKED_EMAIL });

    // Só o e-mail: o telefone da reserva fica.
    const b = await reservation(h, BOOKED_PHONE, BOOKED_EMAIL);
    const tb = tokenOf((await issuePrecheckinLink(h.desk, h.slug, b, NOW)).url);
    await submitPrecheckin(tb, { ...full, phone: null }, true, ip(), NOW);
    expect(await contact(b.reservationId)).toEqual({ phone: BOOKED_PHONE, email: full.email });
  });

  it('reserva cancelada depois do link: a página dá 404 e o envio é recusado', async () => {
    const h = await hotel('cancel');
    const r = await reservation(h);
    const token = tokenOf((await issuePrecheckinLink(h.desk, h.slug, r, NOW)).url);
    await owner.query(`update reservation set status = 'CANCELLED' where id = $1`, [
      r.reservationId,
    ]);
    expect(await findPrecheckin(token, NOW)).toBeNull();
    await expect(submitPrecheckin(token, full, true, ip(), NOW)).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  it('depois que o hóspede enviou, não se gera link novo', async () => {
    const h = await hotel('afterSubmit'.toLowerCase());
    const r = await reservation(h);
    const token = tokenOf((await issuePrecheckinLink(h.desk, h.slug, r, NOW)).url);
    await submitPrecheckin(token, full, true, ip(), NOW);
    await expect(issuePrecheckinLink(h.desk, h.slug, r, NOW)).rejects.toBeInstanceOf(
      PrecheckinClosedError,
    );
    await expect(issuePrecheckinLink(h.desk, h.slug, r, NOW)).rejects.toThrow(
      PRECHECKIN_ALREADY_SUBMITTED,
    );
    // O link enviado continua o mesmo (mostra "Recebido").
    expect((await findPrecheckin(token, NOW))!.submitted).toBe(true);
  });
});
