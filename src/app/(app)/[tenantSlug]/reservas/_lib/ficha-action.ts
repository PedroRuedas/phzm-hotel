/**
 * Moldura da action "Ficha do hóspede" (`frontdesk.operate`): lê o formulário (telefone no
 * jeito brasileiro vira E.164), roda o serviço e traduz os erros por campo. Documentos em
 * branco não vão para o serviço: ele mantém o que já está gravado.
 */
import { revalidatePath } from 'next/cache';
import { ZodError } from 'zod';

import { normalizeBrPhone } from '@/lib/phone';
import {
  CompanionLimitError,
  type AddCompanionInput,
  type RemoveCompanionInput,
} from '@/modules/guests/companions';
import { GuestAnonymizedError, type SaveFichaInput } from '@/modules/guests/ficha';
import {
  BIRTH_AFTER_CHECK_IN,
  NEW_DOCUMENT_NUMBER,
  STALE_OPTION,
} from '@/modules/guests/ficha-rules';
import { PrecheckinClosedError } from '@/modules/guests/precheckin';
import type { SetWhatsappOptInInput } from '@/modules/guests/whatsapp-consent';
import { MessageNotSentError } from '@/modules/messages/manual';

import { type ActionFailure, type Guarded, runMemberAction } from '../../_lib/member-action';
import { FormInputError, FormReader } from '../../_lib/settings-action';
import { NO_PERMISSION } from '../../mapa/_lib/reservation-action';
import { translateDeskError } from './desk-action';

const CHECK_FIELDS = 'Confira os campos destacados.';

export const FICHA_FIELD_MESSAGES = {
  name: 'Informe o nome completo, em até 120 caracteres.',
  socialName: 'Nome social em até 120 caracteres.',
  phone: 'Telefone com DDD, como (11) 98765-4321, ou com + e o código do país.',
  email: 'Confira o e-mail, como nome@exemplo.com.',
  nationalityCountry: 'Escolha a nacionalidade.',
  residenceCountry: 'Escolha o país onde a pessoa mora.',
  gender: 'Escolha uma opção da lista.',
  birthDate: 'Confira a data de nascimento.',
  cpf: 'CPF inválido. Confira os 11 números.',
  documentType: 'Escolha o tipo de documento.',
  documentNumber: 'Número do documento em até 40 caracteres.',
  zipCode: 'CEP com 8 números, como 01310-100.',
  street: 'Rua em até 120 caracteres.',
  number: 'Número em até 20 caracteres.',
  complement: 'Complemento em até 60 caracteres.',
  district: 'Bairro em até 80 caracteres.',
  cityCode: 'Escolha a cidade na lista.',
  cityName: 'Escolha a cidade na lista.',
  state: 'Escolha a cidade na lista.',
  guardianDocument: 'Documento do responsável em até 40 caracteres.',
  travelReason: 'Escolha o motivo da viagem.',
  transportMode: 'Escolha o meio de transporte.',
} as const;

export const FICHA_FIELDS = Object.keys(FICHA_FIELD_MESSAGES);

type Field = keyof typeof FICHA_FIELD_MESSAGES;

function translateFichaError(error: unknown, at: number): ActionFailure {
  if (error instanceof FormInputError) {
    return { ok: false, at, error: CHECK_FIELDS, fieldErrors: error.fieldErrors };
  }
  if (error instanceof ZodError) {
    const fieldErrors: Record<string, string> = {};
    for (const issue of error.issues) {
      // Caminho do serviço: ['data', campo].
      const key = String(issue.path[0] === 'data' ? issue.path[1] : issue.path[0]);
      const own =
        issue.message === BIRTH_AFTER_CHECK_IN ||
        issue.message === NEW_DOCUMENT_NUMBER ||
        issue.message === STALE_OPTION;
      const message = own ? issue.message : FICHA_FIELD_MESSAGES[key as Field];
      if (message) fieldErrors[key] ??= message;
    }
    if (Object.keys(fieldErrors).length > 0) {
      return { ok: false, at, error: CHECK_FIELDS, fieldErrors };
    }
  }
  if (
    error instanceof GuestAnonymizedError ||
    error instanceof PrecheckinClosedError ||
    error instanceof CompanionLimitError ||
    error instanceof MessageNotSentError
  ) {
    return { ok: false, at, error: error.message };
  }
  return translateDeskError(error, at);
}

export async function runFichaAction<T>(
  tenantSlug: string,
  work: (requestHeaders: Headers) => Promise<T>,
): Promise<Guarded<T>> {
  const result = await runMemberAction(
    tenantSlug,
    { permission: 'frontdesk.operate', denied: NO_PERMISSION, page: 'reservas' },
    work,
    translateFichaError,
  );
  if (result.ok) revalidatePath(`/${tenantSlug}/reservas`, 'layout');
  return result;
}

/**
 * Lê os campos da ficha. Telefone digitado no jeito brasileiro vira E.164. `prefix` vai na
 * frente do nome de cada campo e das chaves de erro (`g1.` → `g1.name`).
 */
function readFichaData(f: FormReader, prefix = ''): Record<string, string | null> {
  const data: Record<string, string | null> = {};
  for (const field of FICHA_FIELDS) data[field] = f.optionalText(`${prefix}${field}`);
  const phone = data.phone;
  if (phone) {
    const e164 = normalizeBrPhone(phone);
    if (!e164) f.fail(`${prefix}phone`, FICHA_FIELD_MESSAGES.phone);
    data.phone = e164;
  }
  if (!data.name) f.fail(`${prefix}name`, FICHA_FIELD_MESSAGES.name);
  // Documento em branco: mantém o gravado (o serviço só troca o que veio preenchido).
  for (const secret of ['cpf', 'documentNumber', 'guardianDocument']) {
    if (!data[secret]) delete data[secret];
  }
  return { ...data, name: data.name ?? '' };
}

/**
 * Lê o formulário da ficha de um hóspede da reserva. `prefix`: a ficha de um formulário com
 * várias (o pré-check-in usa `g<slot>.`); os erros de formato saem com o mesmo prefixo.
 */
export function readFicha(form: FormData, prefix = ''): SaveFichaInput {
  const f = new FormReader(form);
  const data = readFichaData(f, prefix);
  f.done();
  return { reservationId: f.text('reservationId'), guestId: f.text('guestId'), data };
}

/** Lê o formulário "Adicionar acompanhante": a ficha e o responsável (opcional). */
export function readAddCompanion(form: FormData): AddCompanionInput {
  const f = new FormReader(form);
  const data = readFichaData(f);
  f.done();
  return {
    reservationId: f.text('reservationId'),
    guardianGuestId: f.optionalText('guardianGuestId'),
    data,
  };
}

export function readRemoveCompanion(form: FormData): RemoveCompanionInput {
  const f = new FormReader(form);
  return { reservationId: f.text('reservationId'), guestId: f.text('guestId') };
}

/** Lê "autorizou avisos pelo WhatsApp" (`optIn=true`) ou "parar mensagens" (`optIn=false`). */
export function readWhatsappOptIn(form: FormData): SetWhatsappOptInInput {
  const f = new FormReader(form);
  return {
    reservationId: f.text('reservationId'),
    guestId: f.text('guestId'),
    optIn: f.text('optIn') === 'true',
  };
}
