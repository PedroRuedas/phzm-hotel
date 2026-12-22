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
  PrecheckinClosedError,
  submitPrecheckin,
} from '@/modules/guests/precheckin';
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

function fieldErrorsOf(error: ZodError): Record<string, string> {
  const out: Record<string, string> = {};
  for (const issue of error.issues) {
    // Do serviço da recepção o caminho vem como ['data', campo].
    const key = String(issue.path[0] === 'data' ? issue.path[1] : issue.path[0]);
    // Mensagens nossas (o que falta, data, consentimento) vão como estão; formato, pela tabela.
    const own =
      issue.code === 'custom' &&
      (issue.message.startsWith('Preencha:') ||
        issue.message === BIRTH_AFTER_CHECK_IN ||
        issue.message === NEW_DOCUMENT_NUMBER ||
        issue.message === STALE_OPTION ||
        issue.message === CONSENT_REQUIRED);
    const message = own ? issue.message : FICHA_FIELD_MESSAGES[key as Field];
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
    const { data } = readFicha(form);
    await submitPrecheckin(token, data, form.get('consent') === 'on', await publicClientIp());
    return { ok: true, at, message: 'Ficha enviada. Obrigado!' };
  } catch (error) {
    if (error instanceof FormInputError) {
      return { ok: false, at, error: CHECK_FIELDS, fieldErrors: error.fieldErrors };
    }
    if (error instanceof ZodError) {
      const fieldErrors = fieldErrorsOf(error);
      return { ok: false, at, error: CHECK_FIELDS, fieldErrors };
    }
    if (error instanceof RateLimitedError || error instanceof PrecheckinClosedError) {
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
