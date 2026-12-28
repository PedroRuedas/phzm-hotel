'use server';

import { ZodError } from 'zod';

import {
  FICHA_FIELD_MESSAGES,
  readFicha,
} from '@/app/(app)/[tenantSlug]/reservas/_lib/ficha-action';
import { FormInputError } from '@/app/(app)/[tenantSlug]/_lib/settings-action';
import type { ActionResult, ActionState } from '@/lib/action-result';
import { GuestAnonymizedError } from '@/modules/guests/ficha';
import {
  BIRTH_AFTER_CHECK_IN,
  NEW_DOCUMENT_NUMBER,
  STALE_OPTION,
} from '@/modules/guests/ficha-rules';
import {
  CONSENT_REQUIRED,
  GUARDIAN_SLOT_INVALID,
  PrecheckinClosedError,
  type PrecheckinGuestInput,
  type PrecheckinSubmission,
  PrecheckinSubmitError,
  type SensitiveInput,
  submitPrecheckin,
} from '@/modules/guests/precheckin';
import {
  DISABILITY_TYPE_FORBIDDEN,
  DISABILITY_TYPE_REQUIRED,
  SENSITIVE_FIELDS,
} from '@/modules/guests/sensitive';
import { NotFoundError } from '@/server/auth/errors';
import { publicClientIp } from '@/server/http/client-ip';
import { RateLimitedError } from '@/server/security/rate-limit';

/**
 * Action da página pública do pré-check-in: sem sessão de propósito (o hóspede não tem
 * conta), como as da reserva pelo site. A proteção é do serviço: o token do link é a
 * credencial (só o hash no banco), limites por IP e por token, ficha completa e
 * consentimento obrigatórios, e um envio só. Toda mensagem é em português.
 */

const CHECK_FIELDS = 'Falta pouco: confira os campos destacados.';
const LINK_GONE = 'Este link não vale mais. Peça um novo à recepção do hotel.';
const GENERIC = 'Não conseguimos enviar agora. Tente de novo em alguns minutos.';

type Field = keyof typeof FICHA_FIELD_MESSAGES;

/** Mensagens nossas, que vão como estão (as de formato saem da tabela do campo). */
const OWN_MESSAGES = new Set([
  BIRTH_AFTER_CHECK_IN,
  NEW_DOCUMENT_NUMBER,
  STALE_OPTION,
  CONSENT_REQUIRED,
  GUARDIAN_SLOT_INVALID,
  DISABILITY_TYPE_REQUIRED,
  DISABILITY_TYPE_FORBIDDEN,
]);

/** Erro de formato de raça e deficiência e do responsável (os campos fora da ficha). */
const EXTRA_FIELD_MESSAGES: Record<string, string> = {
  race: 'Escolha uma opção da lista.',
  disability: 'Escolha uma opção da lista.',
  disabilityType: 'Escolha o tipo de deficiência.',
  guardianSlot: GUARDIAN_SLOT_INVALID,
};

/**
 * Caminho do erro → nome do campo no formulário. O serviço devolve `['guests', slot, campo]`
 * (ou `['guests', slot, 'sensitive', campo]`); no formulário cada hóspede tem o prefixo
 * `g<slot>.` (`g0.cpf`, `g1.race`).
 */
function fieldKeyOf(path: readonly PropertyKey[]): { key: string; field: string } {
  if (path[0] === 'guests' && typeof path[1] === 'number') {
    const field = String(path.at(-1) ?? '');
    return { key: `g${path[1]}.${field}`, field };
  }
  // Do serviço da recepção o caminho vem como ['data', campo].
  const field = String(path[0] === 'data' ? path[1] : path[0]);
  return { key: field, field };
}

function fieldErrorsOf(error: ZodError): Record<string, string> {
  const out: Record<string, string> = {};
  for (const issue of error.issues) {
    const { key, field } = fieldKeyOf(issue.path);
    const own =
      issue.code === 'custom' &&
      (issue.message.startsWith('Preencha:') || OWN_MESSAGES.has(issue.message));
    const message = own
      ? issue.message
      : (FICHA_FIELD_MESSAGES[field as Field] ?? EXTRA_FIELD_MESSAGES[field]);
    if (message) out[key] ??= message;
  }
  return out;
}

const SLOT = /^\d{1,2}$/;

/** Os hóspedes do formulário: um `slots` oculto por ficha (o principal, 0, sempre vai). */
function slotsOf(form: FormData): number[] {
  const slots = new Set([0]);
  for (const value of form.getAll('slots')) {
    if (typeof value === 'string' && SLOT.test(value)) slots.add(Number(value));
  }
  return [...slots].sort((a, b) => a - b);
}

function text(form: FormData, name: string): string | null {
  const value = form.get(name);
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/**
 * Lê o formulário inteiro: a ficha de cada hóspede (`g<slot>.<campo>`), o responsável do menor,
 * raça e deficiência com o consentimento de cada um, as caixas das fotos e os ids das fotos que
 * cada um subiu (`g<slot>.documentIds`). Erros de formato de todas as fichas saem juntos.
 */
function readSubmission(form: FormData): PrecheckinSubmission {
  const errors: Record<string, string> = {};
  const guests: PrecheckinGuestInput[] = [];
  let documentsConsent = false;
  for (const slot of slotsOf(form)) {
    const prefix = `g${slot}.`;
    let data: Record<string, unknown> = {};
    try {
      ({ data } = readFicha(form, prefix));
    } catch (error) {
      if (!(error instanceof FormInputError)) throw error;
      Object.assign(errors, error.fieldErrors);
    }
    const guardian = text(form, `${prefix}guardianSlot`);
    const sensitive: SensitiveInput = {};
    for (const field of SENSITIVE_FIELDS) sensitive[field] = text(form, `${prefix}${field}`);
    if (form.get(`${prefix}documentsConsent`) === 'on') documentsConsent = true;
    const documentIds = form
      .getAll(`${prefix}documentIds`)
      .filter((value): value is string => typeof value === 'string' && value !== '');
    guests.push({
      slot,
      data,
      ...(slot > 0 && guardian !== null && SLOT.test(guardian)
        ? { guardianSlot: Number(guardian) }
        : {}),
      sensitive,
      sensitiveConsent: form.get(`${prefix}sensitiveConsent`) === 'on',
      guardianConfirmed: form.get(`${prefix}guardianConfirmed`) === 'on',
      documentIds,
    });
  }
  if (Object.keys(errors).length > 0) throw new FormInputError(errors);
  return {
    consent: form.get('consent') === 'on',
    documentsConsent,
    whatsappOptIn: form.get('whatsappOptIn') === 'on',
    guests,
  };
}

export async function submitPrecheckinAction(
  token: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  const at = Date.now();
  try {
    await submitPrecheckin(token, readSubmission(form), await publicClientIp());
    return { ok: true, at, message: 'Ficha enviada. Obrigado!' };
  } catch (error) {
    if (error instanceof FormInputError) {
      return { ok: false, at, error: CHECK_FIELDS, fieldErrors: error.fieldErrors };
    }
    if (error instanceof ZodError) {
      const fieldErrors = fieldErrorsOf(error);
      return { ok: false, at, error: CHECK_FIELDS, fieldErrors };
    }
    if (
      error instanceof RateLimitedError ||
      error instanceof PrecheckinClosedError ||
      error instanceof PrecheckinSubmitError
    ) {
      return { ok: false, at, error: error.message };
    }
    if (error instanceof NotFoundError || error instanceof GuestAnonymizedError) {
      return { ok: false, at, error: LINK_GONE };
    }
    // Sem os dados do formulário no log: só o tipo do erro.
    console.error('submitPrecheckinAction: falha ao enviar', (error as Error)?.name);
    return { ok: false, at, error: GENERIC };
  }
}
