/**
 * Moldura das actions "Dados opcionais (raça e deficiência)" e "Apagar documento" na ficha: a
 * guarda é `guests.view_documents` (gravar e remover pedem também `frontdesk.operate`, no serviço), lê o
 * formulário e traduz os erros por campo. Mostrar só lê: não revalida a página.
 */
import { revalidatePath } from 'next/cache';
import { ZodError } from 'zod';

import type { DeleteDocumentInput } from '@/modules/documents/documents';
import { GuestAnonymizedError } from '@/modules/guests/ficha';
import type { SaveSensitiveInput, SensitiveTarget } from '@/modules/guests/sensitive';
import { SecretError } from '@/server/security/secrets';

import { type ActionFailure, type Guarded, runMemberAction } from '../../_lib/member-action';
import { FormReader } from '../../_lib/settings-action';
import { NO_PERMISSION } from '../../mapa/_lib/reservation-action';
import { translateDeskError } from './desk-action';

const CHECK_FIELDS = 'Confira os campos destacados.';
export const SENSITIVE_UNREADABLE =
  'Não deu para abrir esses dados. Remova e peça ao hóspede para informar de novo.';

export const SENSITIVE_FIELD_MESSAGES = {
  guestAsked: 'Marque que o hóspede pediu para informar.',
  race: 'Escolha uma opção da lista.',
  disability: 'Escolha uma opção da lista.',
  disabilityType: 'Escolha uma opção da lista.',
} as const;

function translateSensitiveError(error: unknown, at: number): ActionFailure {
  if (error instanceof ZodError) {
    const fieldErrors: Record<string, string> = {};
    for (const issue of error.issues) {
      // Caminho do serviço: ['data', campo] ou ['guestAsked'].
      const key = String(issue.path[0] === 'data' ? issue.path[1] : issue.path[0]);
      // As mensagens `custom` do serviço já são pt-BR (tipo obrigatório, opção desativada).
      const message =
        issue.code === 'custom'
          ? issue.message
          : SENSITIVE_FIELD_MESSAGES[key as keyof typeof SENSITIVE_FIELD_MESSAGES];
      if (message) fieldErrors[key] ??= message;
    }
    if (Object.keys(fieldErrors).length > 0) {
      return { ok: false, at, error: CHECK_FIELDS, fieldErrors };
    }
  }
  if (error instanceof GuestAnonymizedError) return { ok: false, at, error: error.message };
  if (error instanceof SecretError) return { ok: false, at, error: SENSITIVE_UNREADABLE };
  return translateDeskError(error, at);
}

export async function runSensitiveAction<T>(
  tenantSlug: string,
  work: (requestHeaders: Headers) => Promise<T>,
  { revalidate = true }: { revalidate?: boolean } = {},
): Promise<Guarded<T>> {
  const result = await runMemberAction(
    tenantSlug,
    { permission: 'guests.view_documents', denied: NO_PERMISSION, page: 'reservas' },
    work,
    translateSensitiveError,
  );
  if (result.ok && revalidate) revalidatePath(`/${tenantSlug}/reservas`, 'layout');
  return result;
}

export function readSensitiveTarget(form: FormData): SensitiveTarget {
  const f = new FormReader(form);
  return { reservationId: f.text('reservationId'), guestId: f.text('guestId') };
}

/** Os três selects e a caixa "O hóspede pediu para informar" (o serviço recusa sem ela). */
export function readSaveSensitive(form: FormData): SaveSensitiveInput {
  const f = new FormReader(form);
  return {
    ...readSensitiveTarget(form),
    guestAsked: f.checked('guestAsked') as true,
    data: {
      race: f.optionalText('race'),
      disability: f.optionalText('disability'),
      disabilityType: f.optionalText('disabilityType'),
    },
  };
}

export function readDeleteDocument(form: FormData): DeleteDocumentInput {
  const f = new FormReader(form);
  return { reservationId: f.text('reservationId'), documentId: f.text('documentId') };
}
