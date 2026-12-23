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
  PrecheckinSubmitError,
  submitPrecheckin,
} from '@/modules/guests/precheckin';
import { DISABILITY_TYPE_FORBIDDEN, DISABILITY_TYPE_REQUIRED } from '@/modules/guests/sensitive';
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

/**
 * Caminho do erro → nome do campo no formulário. O serviço devolve `['guests', slot, campo]`
 * (ou `['guests', slot, 'sensitive', campo]`): o principal (slot 0) usa o nome simples, como o
 * formulário de hoje; os acompanhantes, `g<slot>.<campo>`.
 */
function fieldKeyOf(path: readonly PropertyKey[]): { key: string; field: string } {
  if (path[0] === 'guests' && typeof path[1] === 'number') {
    const rest = path.slice(2).map(String);
    const field = rest.at(-1) ?? '';
    const name = rest.join('.');
    return { key: path[1] === 0 ? name : `g${path[1]}.${name}`, field };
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
    const message = own ? issue.message : FICHA_FIELD_MESSAGES[field as Field];
    if (message) out[key] ??= message;
  }
  return out;
}

export async function submitPrecheckinAction(
  token: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  const at = Date.now();
  try {
    // O formulário de hoje é só o do principal (slot 0); os acompanhantes chegam na Tarefa 9c.
    const { data } = readFicha(form);
    await submitPrecheckin(
      token,
      { consent: form.get('consent') === 'on', guests: [{ slot: 0, data }] },
      await publicClientIp(),
    );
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
