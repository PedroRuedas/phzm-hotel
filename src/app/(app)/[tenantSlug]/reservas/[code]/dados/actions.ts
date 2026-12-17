'use server';

import type { ActionResult, ActionState } from '@/lib/action-result';
import { anonymizeGuests } from '@/modules/guests/lgpd';

import { readAnonymize, runLgpdAction } from '../../_lib/lgpd-action';

/** Anonimiza o hóspede da reserva e os marcados (`guests.export_delete`). Tudo ou nada. */
export async function anonymizeGuestsAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  const result = await runLgpdAction(tenantSlug, (h) =>
    anonymizeGuests(h, tenantSlug, readAnonymize(form)),
  );
  if (!result.ok) return result;
  const n = result.value.guests;
  return {
    ok: true,
    at: result.at,
    message:
      n === 1
        ? 'Dados pessoais apagados. A reserva, os valores e os pagamentos continuam no histórico.'
        : `Dados pessoais de ${n} cadastros apagados. Reservas, valores e pagamentos continuam no histórico.`,
  };
}
