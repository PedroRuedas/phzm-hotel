'use server';

import type { ActionResult, ActionState } from '@/lib/action-result';
import {
  createRoom,
  createRoomType,
  deleteRoomType,
  updateRoom,
  updateRoomType,
} from '@/modules/inventory/inventory';

import { FormReader, runSettingsAction } from '../_lib/settings-action';

// Tarifas lista os tipos (seletor e prévia): toda mudança de inventário refresca as duas.
const REVALIDATE = ['quartos', 'tarifas'];

const OCCUPANCY = 'Informe um número de pessoas de 1 a 50.';
const MONEY = 'Informe um valor em reais, como 250,00.';

const TYPE_FIELDS = {
  name: 'Informe o nome do tipo, com até 80 caracteres.',
  description: 'A descrição pode ter até 2.000 caracteres.',
  baseOccupancy: OCCUPANCY,
  maxOccupancy: OCCUPANCY,
  basePrice: MONEY,
  extraAdultPrice: MONEY,
  extraChildPrice: MONEY,
  childMaxAge: 'Informe uma idade de 0 a 17 anos.',
};

const ROOM_FIELDS = {
  name: 'Informe o nome do quarto, com até 40 caracteres.',
  floor: 'O andar pode ter até 20 caracteres.',
  roomTypeId: 'Escolha o tipo do quarto.',
  sortOrder: 'Informe um número inteiro a partir de 0.',
};

/**
 * Remove as chaves `undefined`: o update do serviço mescla `{ ...gravado, ...patch }`, e uma
 * chave presente com `undefined` apagaria o valor gravado (o schema poria o padrão).
 */
function definedOnly<T extends Record<string, unknown>>(input: T): T {
  return Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) as T;
}

function readRoomType(form: FormData) {
  const f = new FormReader(form);
  const input = {
    name: f.text('name'),
    description: f.optionalText('description'),
    basePrice: f.money('basePrice', { required: true }) ?? 0,
    extraAdultPrice: f.money('extraAdultPrice', { required: false }) ?? 0,
    extraChildPrice: f.money('extraChildPrice', { required: false }) ?? 0,
    baseOccupancy: f.int('baseOccupancy', OCCUPANCY),
    maxOccupancy: f.int('maxOccupancy', OCCUPANCY),
    // Em branco: undefined. Na criação o serviço aplica o padrão (12); na edição o valor
    // gravado fica como está.
    childMaxAge: f.optionalInt('childMaxAge', TYPE_FIELDS.childMaxAge) ?? undefined,
  };
  f.done();
  return definedOnly(input);
}

function readRoom(form: FormData) {
  const f = new FormReader(form);
  const input = {
    roomTypeId: f.text('roomTypeId'),
    name: f.text('name'),
    floor: f.optionalText('floor'),
    // Em branco: o padrão do serviço (0) na criação, o valor gravado na edição.
    sortOrder: f.optionalInt('sortOrder', ROOM_FIELDS.sortOrder) ?? undefined,
  };
  f.done();
  return definedOnly(input);
}

export async function createRoomTypeAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  return runSettingsAction(
    tenantSlug,
    {
      page: 'quartos',
      revalidate: REVALIDATE,
      success: 'Tipo de quarto criado.',
      fieldMessages: TYPE_FIELDS,
    },
    async (h) => {
      await createRoomType(h, tenantSlug, readRoomType(form));
    },
  );
}

export async function updateRoomTypeAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  return runSettingsAction(
    tenantSlug,
    {
      page: 'quartos',
      revalidate: REVALIDATE,
      success: 'Tipo de quarto atualizado.',
      fieldMessages: TYPE_FIELDS,
    },
    async (h) => {
      const id = new FormReader(form).text('id');
      await updateRoomType(h, tenantSlug, { id, ...readRoomType(form) });
    },
  );
}

export async function deleteRoomTypeAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  return runSettingsAction(
    tenantSlug,
    { page: 'quartos', revalidate: REVALIDATE, success: 'Tipo de quarto excluído.' },
    async (h) => {
      await deleteRoomType(h, tenantSlug, new FormReader(form).text('id'));
    },
  );
}

export async function createRoomAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  return runSettingsAction(
    tenantSlug,
    {
      page: 'quartos',
      revalidate: REVALIDATE,
      success: 'Quarto adicionado.',
      fieldMessages: ROOM_FIELDS,
    },
    async (h) => {
      await createRoom(h, tenantSlug, readRoom(form));
    },
  );
}

export async function updateRoomAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  return runSettingsAction(
    tenantSlug,
    {
      page: 'quartos',
      revalidate: REVALIDATE,
      success: 'Quarto atualizado.',
      fieldMessages: ROOM_FIELDS,
    },
    async (h) => {
      const id = new FormReader(form).text('id');
      await updateRoom(h, tenantSlug, { id, ...readRoom(form) });
    },
  );
}

/** Ativa ou desativa um quarto (`active` = 'true' | 'false'). */
export async function setRoomActiveAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  const active = form.get('active') === 'true';
  return runSettingsAction(
    tenantSlug,
    {
      page: 'quartos',
      revalidate: REVALIDATE,
      success: active ? 'Quarto reativado.' : 'Quarto desativado.',
    },
    async (h) => {
      await updateRoom(h, tenantSlug, { id: new FormReader(form).text('id'), active });
    },
  );
}
