'use server';

import { redirect } from 'next/navigation';

import type { ActionResult } from '@/lib/action-result';
import { acceptTerms, TermsVersionNotAcceptableError } from '@/modules/billing/terms-acceptance';
import { ForbiddenError } from '@/server/auth/errors';

import { type ActionFailure, runMemberAction } from '../_lib/member-action';

const NO_PERMISSION = 'Só o dono do hotel pode aceitar os termos novos.';
const GENERIC = 'Não foi possível registrar o aceite agora. Tente de novo em instantes.';

function translate(error: unknown, at: number): ActionFailure {
  if (error instanceof ForbiddenError) return { ok: false, at, error: NO_PERMISSION };
  if (error instanceof TermsVersionNotAcceptableError)
    return { ok: false, at, error: error.message };
  console.error('termos action: falha inesperada', error instanceof Error ? error.name : error);
  return { ok: false, at, error: GENERIC };
}

/** O Dono aceita a versão dos termos mostrada na página e volta ao painel. Só o dono. */
export async function acceptTermsAction(
  tenantSlug: string,
  _prev: unknown,
  formData: FormData,
): Promise<ActionResult> {
  const result = await runMemberAction(
    tenantSlug,
    { permission: 'terms.accept', denied: NO_PERMISSION, page: 'termos-atualizados' },
    (h) => acceptTerms(h, tenantSlug, { version: String(formData.get('version') ?? '') }),
    translate,
  );
  if (!result.ok) return result;
  redirect(`/${encodeURIComponent(tenantSlug)}`);
}
