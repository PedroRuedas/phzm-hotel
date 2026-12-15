'use server';

import type { ActionResult, ActionState } from '@/lib/action-result';
import { addIcalFeed, removeIcalFeed, rotateExportToken } from '@/modules/ical/feeds';
import { icalErrorMessage } from '@/modules/ical/messages';
import { syncFeedNow } from '@/modules/ical/sync';

import { formText, runCalendarAction } from './calendar-action';

/** Cadastra um calendário externo (Booking, Airbnb ou outro) no quarto. */
export async function addIcalFeedAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  return runCalendarAction(tenantSlug, form, 'Calendário adicionado.', async (h) => {
    await addIcalFeed(h, tenantSlug, {
      roomId: formText(form, 'roomId'),
      channel: formText(form, 'channel') as never,
      url: formText(form, 'url'),
    });
  });
}

/** Tira o calendário e libera as noites que ele bloqueava. */
export async function removeIcalFeedAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  return runCalendarAction(tenantSlug, form, 'Calendário removido.', async (h) => {
    await removeIcalFeed(h, tenantSlug, { feedId: formText(form, 'feedId') });
  });
}

/** "Sincronizar agora": baixa o calendário já, sem esperar os 15 minutos do job. */
export async function syncFeedNowAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  return runCalendarAction(tenantSlug, form, 'Calendário sincronizado.', async (h) => {
    const result = await syncFeedNow(h, tenantSlug, { feedId: formText(form, 'feedId') });
    if (!result.ok) return { error: icalErrorMessage(result.error ?? '') };
    if (result.conflicts > 0) {
      return {
        message:
          result.conflicts === 1
            ? 'Sincronizado, com 1 conflito: veja o aviso em Hoje.'
            : `Sincronizado, com ${result.conflicts} conflitos: veja os avisos em Hoje.`,
      };
    }
  });
}

/** Gera um link de exportação novo; o antigo para de funcionar na hora. */
export async function rotateExportTokenAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  return runCalendarAction(
    tenantSlug,
    form,
    'Link novo gerado. Troque o link cadastrado no canal.',
    async (h) => {
      await rotateExportToken(h, tenantSlug, {
        roomId: formText(form, 'roomId'),
        channel: formText(form, 'channel') as never,
      });
    },
  );
}
