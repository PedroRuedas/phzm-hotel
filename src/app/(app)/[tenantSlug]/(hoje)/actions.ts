'use server';

import type { ActionResult } from '@/lib/action-result';
import { dismissOnboarding } from '@/modules/onboarding/checklist';

import { type ActionFailure, runMemberAction } from '../_lib/member-action';

const NO_PERMISSION = 'Só o dono ou o gerente podem mexer nos primeiros passos.';
const GENERIC = 'Não foi possível esconder agora. Tente de novo em instantes.';

function translate(error: unknown, at: number): ActionFailure {
  console.error('hoje action: falha inesperada', error instanceof Error ? error.name : error);
  return { ok: false, at, error: GENERIC };
}

/** Esconde o cartão "Primeiros passos" deste hotel. Dono e Gerente. */
export async function dismissOnboardingAction(
  tenantSlug: string,
  /* eslint-disable-next-line @typescript-eslint/no-unused-vars -- assinatura de useActionState */
  _prev: unknown,
  /* eslint-disable-next-line @typescript-eslint/no-unused-vars -- assinatura de useActionState */
  _formData: FormData,
): Promise<ActionResult> {
  const result = await runMemberAction(
    tenantSlug,
    { permission: 'settings.manage', denied: NO_PERMISSION, page: '' },
    (h) => dismissOnboarding(h, tenantSlug),
    translate,
  );
  if (!result.ok) return result;
  return { ok: true, at: result.at, message: 'Primeiros passos escondidos.' };
}
