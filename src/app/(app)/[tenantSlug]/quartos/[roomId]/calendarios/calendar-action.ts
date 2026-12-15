/**
 * Moldura das actions dos calendários do quarto (fora do `actions.ts`, que só pode exportar
 * actions). Exige `settings.manage` antes de ler o formulário; o serviço autoriza de novo.
 * Cada erro conhecido vira pt-BR; nada cru chega à tela, e a URL importada nunca aparece.
 */
import { revalidatePath } from 'next/cache';
import { ZodError } from 'zod';

import type { ActionResult } from '@/lib/action-result';
import { EncryptionNotConfiguredError, IcalFeedExistsError } from '@/modules/ical/feeds';
import { IcalFetchError } from '@/modules/ical/fetch';
import { icalErrorMessage } from '@/modules/ical/messages';
import { ForbiddenError, NotFoundError } from '@/server/auth/errors';
import { RateLimitedError } from '@/server/security/rate-limit';

import { type ActionFailure, runMemberAction } from '../../../_lib/member-action';

export const NO_CALENDAR_PERMISSION =
  'Só o dono ou o gerente podem mudar os calendários do quarto.';
const GENERIC = 'Não foi possível salvar agora. Atualize a página e tente de novo.';
const NOT_FOUND = 'Não encontramos esse calendário. Ele pode ter sido removido; atualize a página.';
const CHECK_FIELDS = 'Confira os campos destacados.';

function translate(error: unknown, at: number): ActionFailure {
  if (error instanceof IcalFetchError) {
    return {
      ok: false,
      at,
      error: CHECK_FIELDS,
      fieldErrors: { url: icalErrorMessage(error.code) },
    };
  }
  if (error instanceof IcalFeedExistsError) {
    return { ok: false, at, error: CHECK_FIELDS, fieldErrors: { url: error.message } };
  }
  if (error instanceof EncryptionNotConfiguredError) return { ok: false, at, error: error.message };
  if (error instanceof RateLimitedError) {
    return { ok: false, at, error: 'Este calendário acabou de sincronizar. Espere um minuto.' };
  }
  if (error instanceof ZodError) {
    const channel = error.issues.some((i) => i.path[0] === 'channel');
    return channel
      ? { ok: false, at, error: CHECK_FIELDS, fieldErrors: { channel: 'Escolha o canal.' } }
      : { ok: false, at, error: GENERIC };
  }
  if (error instanceof NotFoundError) return { ok: false, at, error: NOT_FOUND };
  if (error instanceof ForbiddenError) return { ok: false, at, error: NO_CALENDAR_PERMISSION };
  console.error('calendar action: falha inesperada', error);
  return { ok: false, at, error: GENERIC };
}

/** O que o trabalho pode devolver: outra mensagem de sucesso, ou uma falha já em pt-BR. */
type Outcome = { message: string } | { error: string } | void;

export function formText(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === 'string' ? value.trim() : '';
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Todo formulário da tela leva o `roomId` (oculto): é para onde a action volta e o que recarrega. */
export async function runCalendarAction(
  tenantSlug: string,
  form: FormData,
  success: string,
  work: (requestHeaders: Headers) => Promise<Outcome>,
): Promise<ActionResult> {
  const roomId = formText(form, 'roomId');
  const page = UUID.test(roomId) ? `quartos/${roomId}/calendarios` : 'quartos';
  const result = await runMemberAction(
    tenantSlug,
    { permission: 'settings.manage', denied: NO_CALENDAR_PERMISSION, page },
    work,
    translate,
  );
  // Falha de sincronização também grava `lastError`: a tela recarrega nos dois casos.
  if (result.ok || result.error !== NO_CALENDAR_PERMISSION) {
    revalidatePath(`/${tenantSlug}/${page}`);
  }
  if (!result.ok) return result;
  const outcome = result.value;
  if (outcome && 'error' in outcome) return { ok: false, at: result.at, error: outcome.error };
  revalidatePath(`/${tenantSlug}/mapa`);
  revalidatePath(`/${tenantSlug}`);
  return { ok: true, at: result.at, message: outcome?.message ?? success };
}
