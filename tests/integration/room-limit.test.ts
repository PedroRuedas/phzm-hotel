import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { RoomLimitError } from '@/modules/billing/gates';
import { createRoom, createRoomType, updateRoom } from '@/modules/inventory/inventory';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { db } from '@/server/db/client';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner } from '../setup/factories';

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

/** Hotel com `rooms` quartos ativos criados direto no banco (o limite do ESSENCIAL é 10 + 2). */
async function hotel(tag: string, opts: { status: 'TRIAL' | 'ACTIVE'; rooms: number }) {
  const email = `${tag}@example.com`;
  const result = await registerHotel({
    acceptTerms: true,
    ownerName: 'Maria Souza',
    email,
    password: PASSWORD,
    hotelName: `Hotel ${tag}`,
    slug: `hotel-${tag}`,
  });
  const headers = await signInHeaders(email, PASSWORD);
  const slug = `hotel-${tag}`;
  const type = await createRoomType(headers, slug, {
    name: 'Standard',
    baseOccupancy: 2,
    maxOccupancy: 3,
    basePrice: 25000,
  });
  const ids: string[] = [];
  for (let i = 0; i < opts.rooms; i++) {
    ids.push((await createRoomAsOwner(owner, result.tenantId, type.id, { name: `Q${i}` })).id);
  }
  await owner.query(`update subscription set plan = 'ESSENCIAL' where tenant_id = $1`, [
    result.tenantId,
  ]);
  await owner.query(`update tenant set status = $2::tenant_status where id = $1`, [
    result.tenantId,
    opts.status,
  ]);
  return { ...result, slug, headers, typeId: type.id, ids };
}

describe('limite de quartos do plano', () => {
  it('ACTIVE ESSENCIAL com 12 quartos ativos: criar o 13º é recusado', async () => {
    const h = await hotel('lim-a', { status: 'ACTIVE', rooms: 12 });
    const error = await createRoom(h.headers, h.slug, {
      roomTypeId: h.typeId,
      name: 'Extra',
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RoomLimitError);
    expect((error as Error).message).toBe(
      'Seu plano permite até 12 quartos. Troque de plano para cadastrar mais.',
    );
  });

  it('o 12º quarto ainda cabe na tolerância', async () => {
    const h = await hotel('lim-b', { status: 'ACTIVE', rooms: 11 });
    await expect(
      createRoom(h.headers, h.slug, { roomTypeId: h.typeId, name: 'Extra' }),
    ).resolves.toHaveProperty('id');
  });

  it('o mesmo hotel em TRIAL cria o 13º quarto', async () => {
    const h = await hotel('lim-c', { status: 'TRIAL', rooms: 12 });
    await expect(
      createRoom(h.headers, h.slug, { roomTypeId: h.typeId, name: 'Extra' }),
    ).resolves.toHaveProperty('id');
  });

  it('reativar um quarto inativo acima do limite é recusado', async () => {
    const h = await hotel('lim-d', { status: 'ACTIVE', rooms: 12 });
    const inactive = await createRoomAsOwner(owner, h.tenantId, h.typeId, {
      name: 'Inativo',
      active: false,
    });
    await expect(
      updateRoom(h.headers, h.slug, { id: inactive.id, active: true }),
    ).rejects.toBeInstanceOf(RoomLimitError);
  });

  it('desativar quarto nunca é recusado, mesmo acima do limite', async () => {
    const h = await hotel('lim-e', { status: 'ACTIVE', rooms: 15 });
    await expect(
      updateRoom(h.headers, h.slug, { id: h.ids[0]!, active: false }),
    ).resolves.toBeUndefined();
  });

  it('editar um quarto já ativo (sem reativar) não passa pelo limite', async () => {
    const h = await hotel('lim-f', { status: 'ACTIVE', rooms: 15 });
    await expect(
      updateRoom(h.headers, h.slug, { id: h.ids[0]!, name: 'Renomeado', active: true }),
    ).resolves.toBeUndefined();
  });

  it('sem assinatura vale POUSADA com o status atual (D5)', async () => {
    const h = await hotel('lim-g', { status: 'ACTIVE', rooms: 27 });
    await owner.query('delete from subscription where tenant_id = $1', [h.tenantId]);
    await expect(
      createRoom(h.headers, h.slug, { roomTypeId: h.typeId, name: 'Extra' }),
    ).rejects.toBeInstanceOf(RoomLimitError);
  });
});
