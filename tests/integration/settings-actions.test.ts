import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

let requestHeaders = new Headers();
vi.mock('next/headers', () => ({ headers: async () => requestHeaders }));
const revalidatePath = vi.fn();
vi.mock('next/cache', () => ({ revalidatePath: (...args: unknown[]) => revalidatePath(...args) }));

/** Erro forçado no serviço, para os casos difíceis de montar de verdade (reserva no tipo). */
const forced: { deleteRoomType?: Error; updateRoom?: Error } = {};
vi.mock('@/modules/inventory/inventory', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/modules/inventory/inventory')>();
  return {
    ...real,
    deleteRoomType: (...args: Parameters<typeof real.deleteRoomType>) =>
      forced.deleteRoomType ? Promise.reject(forced.deleteRoomType) : real.deleteRoomType(...args),
    updateRoom: (...args: Parameters<typeof real.updateRoom>) =>
      forced.updateRoom ? Promise.reject(forced.updateRoom) : real.updateRoom(...args),
  };
});

import {
  createRoomAction,
  createRoomTypeAction,
  deleteRoomTypeAction,
  setRoomActiveAction,
  updateRoomAction,
  updateRoomTypeAction,
} from '@/app/(app)/[tenantSlug]/quartos/actions';
import {
  addHolidayAction,
  createPriceRuleAction,
  deletePriceRuleAction,
} from '@/app/(app)/[tenantSlug]/tarifas/actions';
import { updateSettingsAction } from '@/app/(app)/[tenantSlug]/configuracoes/actions';
import { notFound } from 'next/navigation';

import { RoomHasFutureStaysError, RoomTypeInUseError } from '@/modules/inventory/inventory';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { db } from '@/server/db/client';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { deleteTenantBySlugAsOwner } from '../setup/factories';

const PASSWORD = 'senha-super-segura';
const tag = randomUUID().slice(0, 8);
const slug = `acoes-${tag}`;
let owner: pg.Client;
let tenantId: string;

function form(fields: Record<string, string | string[]>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) {
    for (const item of Array.isArray(v) ? v : [v]) fd.append(k, item);
  }
  return fd;
}

async function typeId(name: string): Promise<string> {
  const { rows } = await owner.query<{ id: string }>(
    'select id from room_type where tenant_id = $1 and name = $2',
    [tenantId, name],
  );
  return rows[0]!.id;
}

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
  const email = `acoes-${tag}@example.com`;
  ({ tenantId } = await registerHotel({
    acceptTerms: true,
    ownerName: 'Beatriz Lins',
    email,
    password: PASSWORD,
    hotelName: `Pousada ações ${tag}`,
    slug,
  }));
  requestHeaders = await signInHeaders(email, PASSWORD);
});

afterAll(async () => {
  await deleteTenantBySlugAsOwner(owner, slug);
  await owner.query('delete from "user" where email = $1', [`acoes-${tag}@example.com`]);
  await owner.end();
  await db.$disconnect();
});

const suite = {
  name: 'Suíte Mar',
  basePrice: 'R$ 250,00',
  baseOccupancy: '2',
  maxOccupancy: '3',
};

describe('actions de quartos e tarifas', () => {
  it('preço inválido vira erro no campo, sem chamar o serviço', async () => {
    const result = await createRoomTypeAction(slug, null, form({ ...suite, basePrice: 'abc' }));
    expect(result).toMatchObject({
      ok: false,
      fieldErrors: { basePrice: 'Informe um valor em reais, como 250,00.' },
    });
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it('cria o tipo em centavos e revalida quartos e tarifas', async () => {
    const result = await createRoomTypeAction(slug, null, form(suite));
    expect(result).toMatchObject({ ok: true, message: 'Tipo de quarto criado.' });
    const { rows } = await owner.query(
      'select base_price, base_occupancy, max_occupancy from room_type where tenant_id = $1',
      [tenantId],
    );
    expect(rows).toEqual([{ base_price: 25000, base_occupancy: 2, max_occupancy: 3 }]);
    expect(revalidatePath).toHaveBeenCalledWith(`/${slug}/quartos`);
    expect(revalidatePath).toHaveBeenCalledWith(`/${slug}/tarifas`);
  });

  it('erros do Zod do serviço e nome duplicado viram mensagens em pt-BR por campo', async () => {
    const tooSmall = await createRoomTypeAction(
      slug,
      null,
      form({ ...suite, name: 'Outro', baseOccupancy: '3', maxOccupancy: '2' }),
    );
    expect(tooSmall).toMatchObject({
      ok: false,
      fieldErrors: { maxOccupancy: 'A ocupação máxima não pode ser menor que a ocupação base.' },
    });
    const zero = await createRoomTypeAction(
      slug,
      null,
      form({ ...suite, name: 'Outro', baseOccupancy: '0' }),
    );
    expect(zero).toMatchObject({
      fieldErrors: { baseOccupancy: 'Informe um número de pessoas de 1 a 50.' },
    });
    const dup = await createRoomTypeAction(slug, null, form(suite));
    expect(dup).toMatchObject({
      ok: false,
      fieldErrors: { name: 'Já existe um tipo de quarto com esse nome.' },
    });
  });

  it('excluir tipo: cada motivo de RoomTypeInUseError tem sua mensagem', async () => {
    const id = await typeId('Suíte Mar');
    expect(await createRoomAction(slug, null, form({ roomTypeId: id, name: '101' }))).toMatchObject(
      { ok: true },
    );
    const rooms = await deleteRoomTypeAction(slug, null, form({ id }));
    expect(rooms).toEqual({
      ok: false,
      at: expect.any(Number),
      error: 'Este tipo ainda tem quartos. Mova os quartos para outro tipo antes de excluir.',
    });

    await createRoomTypeAction(slug, null, form({ ...suite, name: 'Chalé' }));
    const chale = await typeId('Chalé');
    const rule = { roomTypeId: chale, kind: 'WEEKEND', name: 'Fds', amount: '320' };
    // Fim de semana sem nenhum dia marcado é recusado no campo.
    expect(await createPriceRuleAction(slug, null, form(rule))).toMatchObject({
      ok: false,
      fieldErrors: { weekdays: 'Escolha ao menos um dia da semana.' },
    });
    expect(
      await createPriceRuleAction(slug, null, form({ ...rule, weekdays: ['5', '6'] })),
    ).toMatchObject({ ok: true });
    expect(await deleteRoomTypeAction(slug, null, form({ id: chale }))).toMatchObject({
      ok: false,
      error:
        'Este tipo tem regras de preço ou planos extras. Remova-os na tela de Tarifas antes de excluir.',
    });

    forced.deleteRoomType = new RoomTypeInUseError('REFERENCED');
    try {
      expect(await deleteRoomTypeAction(slug, null, form({ id: chale }))).toMatchObject({
        ok: false,
        error: 'Este tipo já foi usado em reservas e não pode ser excluído.',
      });
    } finally {
      delete forced.deleteRoomType;
    }
  });

  it('trocar o tipo de quarto com estadias futuras mostra a mensagem de troca de tipo', async () => {
    forced.updateRoom = new RoomHasFutureStaysError('RETYPE');
    try {
      const result = await updateRoomAction(
        slug,
        null,
        form({ id: randomUUID(), name: 'Q1', roomTypeId: randomUUID() }),
      );
      expect(result).toMatchObject({
        ok: false,
        error: 'Este quarto tem reservas futuras. Mova ou cancele antes de mudar o tipo.',
      });
    } finally {
      delete forced.updateRoom;
    }
  });

  it('desativar quarto com estadias futuras mostra a mensagem do brief', async () => {
    forced.updateRoom = new RoomHasFutureStaysError();
    try {
      const result = await setRoomActiveAction(
        slug,
        null,
        form({ id: randomUUID(), active: 'false' }),
      );
      expect(result).toMatchObject({
        ok: false,
        error: 'Este quarto tem reservas futuras. Mova ou cancele antes de desativar.',
      });
    } finally {
      delete forced.updateRoom;
    }
  });

  it('regra: valor e percentual juntos, e item inexistente, viram mensagens', async () => {
    const chale = await typeId('Chalé');
    const both = await createPriceRuleAction(
      slug,
      null,
      form({ roomTypeId: chale, kind: 'SEASON', name: 'Verão', amount: '300', pctAdjust: '10' }),
    );
    expect(both).toMatchObject({
      ok: false,
      fieldErrors: { amount: 'Informe o valor da diária ou o ajuste percentual (só um dos dois).' },
    });
    const missing = await deletePriceRuleAction(slug, null, form({ id: randomUUID() }));
    expect(missing).toMatchObject({
      ok: false,
      error: 'Não encontramos esse item. Ele pode ter sido removido; atualize a página.',
    });
  });

  it('feriado duplicado: erro no campo da data', async () => {
    const fields = { date: '2030-06-13', name: 'Santo Antônio' };
    expect(await addHolidayAction(slug, null, form(fields))).toMatchObject({ ok: true });
    expect(await addHolidayAction(slug, null, form(fields))).toMatchObject({
      ok: false,
      fieldErrors: { date: 'Já existe um feriado nessa data.' },
    });
  });

  it('falha inesperada não vaza o erro cru', async () => {
    forced.deleteRoomType = new Error('connection reset: segredo interno');
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await deleteRoomTypeAction(slug, null, form({ id: randomUUID() }));
      expect(result).toEqual({
        ok: false,
        at: expect.any(Number),
        error: 'Não foi possível salvar agora. Atualize a página e tente de novo.',
      });
    } finally {
      delete forced.deleteRoomType;
      spy.mockRestore();
    }
  });

  it('edição com idade de criança e ordem em branco mantém os valores gravados', async () => {
    const id = await typeId('Suíte Mar');
    await owner.query('update room_type set child_max_age = 9 where id = $1', [id]);
    const result = await updateRoomTypeAction(
      slug,
      null,
      form({ ...suite, id, basePrice: '260,00', childMaxAge: '' }),
    );
    expect(result).toMatchObject({ ok: true });
    const { rows } = await owner.query(
      'select child_max_age, base_price from room_type where id = $1',
      [id],
    );
    expect(rows[0]).toEqual({ child_max_age: 9, base_price: 26000 });

    const { rows: rooms } = await owner.query<{ id: string }>(
      `select id from room where room_type_id = $1 and name = '101'`,
      [id],
    );
    const roomId = rooms[0]!.id;
    await owner.query('update room set sort_order = 7 where id = $1', [roomId]);
    expect(
      await updateRoomAction(
        slug,
        null,
        form({ id: roomId, roomTypeId: id, name: '101', floor: '', sortOrder: '' }),
      ),
    ).toMatchObject({ ok: true });
    const { rows: after } = await owner.query('select sort_order from room where id = $1', [
      roomId,
    ]);
    expect(after[0]).toEqual({ sort_order: 7 });
  });

  it('redirect/notFound/forbidden lançados dentro do serviço não são engolidos', async () => {
    let interrupt: unknown;
    try {
      notFound();
    } catch (error) {
      interrupt = error;
    }
    forced.deleteRoomType = interrupt as Error;
    try {
      await expect(deleteRoomTypeAction(slug, null, form({ id: randomUUID() }))).rejects.toBe(
        interrupt,
      );
    } finally {
      delete forced.deleteRoomType;
    }
  });
});

describe('action de configurações', () => {
  const settingsForm = (fields: Record<string, string>) =>
    form({
      depositType: 'PCT',
      depositValue: '30',
      siteHoldMinutes: '30',
      deskHoldHours: '24',
      noShowCutoffTime: '18:00',
      pixKey: '',
      pixKeyType: '',
      pixHolderName: '',
      whatsappContact: '',
      addressLine: '',
      publicDescription: '',
      ...fields,
    });

  it('chave Pix sem tipo (e tipo sem chave) vira erro em pt-BR no campo', async () => {
    expect(
      await updateSettingsAction(slug, null, settingsForm({ pixKey: 'pix@pousada.com' })),
    ).toMatchObject({ ok: false, fieldErrors: { pixKeyType: 'Escolha o tipo da chave Pix.' } });
    expect(
      await updateSettingsAction(slug, null, settingsForm({ pixKeyType: 'EMAIL' })),
    ).toMatchObject({ ok: false, fieldErrors: { pixKey: 'Informe a chave Pix.' } });
  });

  it('pagamento total não apaga o valor do sinal; voltar ao percentual o recupera', async () => {
    expect(
      await updateSettingsAction(slug, null, settingsForm({ depositValue: '45' })),
    ).toMatchObject({ ok: true });
    expect(
      await updateSettingsAction(
        slug,
        null,
        settingsForm({ depositType: 'FULL', depositValue: '' }),
      ),
    ).toMatchObject({ ok: true });
    const { rows } = await owner.query(
      'select deposit_type::text as type, deposit_value as value from tenant_settings where tenant_id = $1',
      [tenantId],
    );
    expect(rows[0]).toEqual({ type: 'FULL', value: 45 });
  });
});
