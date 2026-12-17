/**
 * Moldura da action "Anonimizar" dos dados do hóspede (`guests.export_delete`): lê o
 * formulário, roda o serviço e traduz os erros. Fora do `actions.ts`, que só exporta actions.
 */
import { revalidatePath } from 'next/cache';

import { GuestAnonymizedError } from '@/modules/guests/ficha';
import { ConfirmNameError, type AnonymizeInput } from '@/modules/guests/lgpd';
import { InvalidTransitionError } from '@/modules/reservations/shared';
import { ForbiddenError, NotFoundError } from '@/server/auth/errors';

import { type ActionFailure, type Guarded, runMemberAction } from '../../_lib/member-action';
import { FormReader } from '../../_lib/settings-action';

export const NO_GUEST_DATA_PERMISSION =
  'Só o dono ou o gerente podem exportar ou anonimizar dados de hóspedes.';
const GONE = 'Não encontramos a reserva ou um dos hóspedes marcados. Atualize a página.';
const GENERIC = 'Não deu para anonimizar agora. Tente de novo em instantes.';

function translateLgpdError(error: unknown, at: number): ActionFailure {
  if (error instanceof ConfirmNameError) {
    return { ok: false, at, error: error.message, fieldErrors: { confirmName: error.message } };
  }
  if (error instanceof InvalidTransitionError || error instanceof GuestAnonymizedError) {
    return { ok: false, at, error: error.message };
  }
  if (error instanceof NotFoundError) return { ok: false, at, error: GONE };
  if (error instanceof ForbiddenError) return { ok: false, at, error: NO_GUEST_DATA_PERMISSION };
  // Só o tipo do erro: a mensagem ou o objeto podem carregar dado pessoal.
  const name = error instanceof Error ? error.name : typeof error;
  const code = (error as { code?: unknown } | null)?.code;
  console.error(
    JSON.stringify({
      event: 'lgpd.unexpected_error',
      name,
      ...(code ? { code: String(code) } : {}),
    }),
  );
  return { ok: false, at, error: GENERIC };
}

export async function runLgpdAction<T>(
  tenantSlug: string,
  work: (requestHeaders: Headers) => Promise<T>,
): Promise<Guarded<T>> {
  const result = await runMemberAction(
    tenantSlug,
    { permission: 'guests.export_delete', denied: NO_GUEST_DATA_PERMISSION, page: 'reservas' },
    work,
    translateLgpdError,
  );
  if (result.ok) revalidatePath(`/${tenantSlug}/reservas`, 'layout');
  return result;
}

/** Reserva, nome digitado e os hóspedes marcados (`guestId`, repetível). */
export function readAnonymize(form: FormData): AnonymizeInput {
  const f = new FormReader(form);
  const guestIds = form.getAll('guestId').filter((v): v is string => typeof v === 'string');
  return {
    reservationId: f.text('reservationId'),
    guestIds,
    confirmName: f.text('confirmName'),
  };
}
