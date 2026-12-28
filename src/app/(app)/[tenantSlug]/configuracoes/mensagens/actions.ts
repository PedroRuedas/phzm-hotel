'use server';

import type { ActionResult, ActionState } from '@/lib/action-result';
import { updateMessageSettings } from '@/modules/settings/settings';

import { FormReader, runSettingsAction } from '../../_lib/settings-action';

const FIELDS = {
  reminderDaysBefore: 'Informe de 1 a 7 dias.',
  arrivalInstructions: 'Escreva até 300 caracteres, numa linha só.',
  reviewUrl: 'Informe o link completo, começando com https://.',
};

/** Todos os campos vêm do formulário: o que fica em branco limpa o valor opcional. */
function readMessageSettings(form: FormData) {
  const f = new FormReader(form);
  const input = {
    reminderEnabled: f.checked('reminderEnabled'),
    reminderDaysBefore: f.int('reminderDaysBefore', FIELDS.reminderDaysBefore),
    arrivalInstructions: f.optionalText('arrivalInstructions'),
    reviewEnabled: f.checked('reviewEnabled'),
    reviewUrl: f.optionalText('reviewUrl'),
  };
  f.done();
  return input;
}

/** Configurações → Mensagens (`settings.manage`): lembrete, instruções de chegada e avaliação. */
export async function updateMessageSettingsAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  return runSettingsAction(
    tenantSlug,
    {
      page: 'configuracoes/mensagens',
      revalidate: ['configuracoes/mensagens'],
      success: 'Mensagens salvas.',
      fieldMessages: FIELDS,
    },
    async (h) => {
      await updateMessageSettings(h, tenantSlug, readMessageSettings(form));
    },
  );
}
