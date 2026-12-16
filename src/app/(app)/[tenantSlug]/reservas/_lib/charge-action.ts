/**
 * Moldura das actions da "Conta" (lançar e estornar consumo): a permissão de cada uma
 * (`frontdesk.operate` para lançar, `reservations.write` para estornar), a leitura do
 * formulário e as mensagens por campo. O resto dos erros segue a tradução da ficha.
 */
import { revalidatePath } from 'next/cache';
import { ZodError } from 'zod';

import type { AddFolioItemInput, VoidFolioItemInput } from '@/modules/reservations/charges';
import type { Action } from '@/server/auth/permissions';

import { type ActionFailure, type Guarded, runMemberAction } from '../../_lib/member-action';
import { FormReader } from '../../_lib/settings-action';
import { NO_PERMISSION } from '../../mapa/_lib/reservation-action';
import { translateDeskError } from './desk-action';

const CHECK_FIELDS = 'Confira os campos destacados.';

export const CHARGE_FIELD_MESSAGES = {
  description: 'Descreva o consumo em até 80 caracteres, como "Água mineral".',
  quantity: 'Informe uma quantidade de 1 a 99.',
  unitPrice: 'Informe um preço maior que zero, até R$ 100.000,00.',
  reason: 'Conte o motivo do estorno em 3 a 200 caracteres.',
} as const;

function translateChargeError(error: unknown, at: number): ActionFailure {
  if (error instanceof ZodError) {
    const fieldErrors: Record<string, string> = {};
    for (const issue of error.issues) {
      const key = String(issue.path[0] ?? '');
      const message = CHARGE_FIELD_MESSAGES[key as keyof typeof CHARGE_FIELD_MESSAGES];
      if (message) fieldErrors[key] ??= message;
    }
    if (Object.keys(fieldErrors).length > 0) {
      return { ok: false, at, error: CHECK_FIELDS, fieldErrors };
    }
  }
  return translateDeskError(error, at);
}

export async function runChargeAction<T>(
  tenantSlug: string,
  permission: Extract<Action, 'frontdesk.operate' | 'reservations.write'>,
  work: (requestHeaders: Headers) => Promise<T>,
): Promise<Guarded<T>> {
  const result = await runMemberAction(
    tenantSlug,
    { permission, denied: NO_PERMISSION, page: 'reservas' },
    work,
    translateChargeError,
  );
  if (result.ok) {
    revalidatePath(`/${tenantSlug}/mapa`);
    revalidatePath(`/${tenantSlug}/reservas`, 'layout');
  }
  return result;
}

/** Lançar consumo: descrição, quantidade e preço unitário em reais (centavos para o serviço). */
export function readFolioItem(form: FormData): AddFolioItemInput {
  const f = new FormReader(form);
  const description = f.text('description');
  if (!description) f.fail('description', CHARGE_FIELD_MESSAGES.description);
  const quantity = f.int('quantity', CHARGE_FIELD_MESSAGES.quantity);
  const unitPrice = f.money('unitPrice', { required: true });
  if (unitPrice === 0) f.fail('unitPrice', CHARGE_FIELD_MESSAGES.unitPrice);
  const stayId = f.text('stayId');
  f.done();
  return {
    reservationId: f.text('reservationId'),
    ...(stayId ? { stayId } : {}),
    description,
    quantity,
    unitPrice: unitPrice ?? 0,
  };
}

/** Estornar consumo: o item e o motivo (obrigatório, fica no histórico). */
export function readVoidFolioItem(form: FormData): VoidFolioItemInput {
  const f = new FormReader(form);
  const reason = f.text('reason');
  if (!reason) f.fail('reason', CHARGE_FIELD_MESSAGES.reason);
  f.done();
  return { itemId: f.text('itemId'), reason };
}
