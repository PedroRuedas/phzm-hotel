'use server';

import type { ActionResult, ActionState } from '@/lib/action-result';
import { DEPOSIT_TYPES, PIX_KEY_TYPES, updateTenantSettings } from '@/modules/settings/settings';

import { FormReader, runSettingsAction } from '../_lib/settings-action';

const FIELDS = {
  depositType: 'Escolha como o sinal é calculado.',
  depositValue: 'Informe o valor do sinal (percentual de 0 a 100, ou reais).',
  siteHoldMinutes: 'Informe de 10 a 120 minutos.',
  deskHoldHours: 'Informe de 1 a 168 horas.',
  noShowCutoffTime: 'Informe o horário no formato HH:MM, como 18:00.',
  pixKey: 'A chave Pix pode ter até 140 caracteres.',
  pixKeyType: 'Escolha o tipo da chave Pix.',
  pixHolderName: 'O nome do titular pode ter até 80 caracteres.',
  whatsappContact: 'Use o formato internacional, como +5511999990000.',
  addressLine: 'O endereço pode ter até 200 caracteres.',
  publicDescription: 'A descrição pode ter até 2.000 caracteres.',
};

function oneOf<T extends string>(values: readonly T[], raw: string): T | null {
  return values.find((v) => v === raw) ?? null;
}

/** Todos os campos vêm do formulário: o que fica em branco limpa o valor opcional. */
function readSettings(form: FormData) {
  const f = new FormReader(form);
  const depositType = oneOf(DEPOSIT_TYPES, f.text('depositType'));
  if (!depositType) f.fail('depositType', FIELDS.depositType);
  const rawKeyType = f.text('pixKeyType');
  const pixKeyType = rawKeyType ? oneOf(PIX_KEY_TYPES, rawKeyType) : null;
  if (rawKeyType && !pixKeyType) f.fail('pixKeyType', FIELDS.pixKeyType);

  // PCT é percentual inteiro; FIXED é em reais (vira centavos); FULL não envia o valor, e o
  // gravado fica para quando o hotel voltar a cobrar só uma parte.
  let depositValue: number | undefined;
  if (depositType === 'PCT') depositValue = f.int('depositValue', FIELDS.depositValue);
  if (depositType === 'FIXED') depositValue = f.money('depositValue', { required: true }) ?? 0;

  // Chave e tipo andam juntos (o serviço confere de novo).
  const pixKey = f.optionalText('pixKey');
  if (pixKey && !rawKeyType) f.fail('pixKeyType', 'Escolha o tipo da chave Pix.');
  if (!pixKey && rawKeyType) f.fail('pixKey', 'Informe a chave Pix.');

  const input = {
    depositType: depositType ?? 'PCT',
    depositValue,
    siteHoldMinutes: f.int('siteHoldMinutes', FIELDS.siteHoldMinutes),
    deskHoldHours: f.int('deskHoldHours', FIELDS.deskHoldHours),
    noShowCutoffTime: f.text('noShowCutoffTime'),
    pixKey,
    pixKeyType,
    pixHolderName: f.optionalText('pixHolderName'),
    whatsappContact: f.optionalText('whatsappContact'),
    addressLine: f.optionalText('addressLine'),
    publicDescription: f.optionalText('publicDescription'),
    publicBookingEnabled: f.checked('publicBookingEnabled'),
  };
  f.done();
  return input;
}

export async function updateSettingsAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  return runSettingsAction(
    tenantSlug,
    {
      page: 'configuracoes',
      revalidate: ['configuracoes'],
      success: 'Configurações salvas.',
      fieldMessages: FIELDS,
    },
    async (h) => {
      await updateTenantSettings(h, tenantSlug, readSettings(form));
    },
  );
}
