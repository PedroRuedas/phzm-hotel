'use server';

import { revalidatePath } from 'next/cache';

import type { ActionResult } from '@/lib/action-result';
import {
  connectTestAccount,
  disconnect,
  TestAccountUnavailableError,
} from '@/modules/payments/connection';
import { ForbiddenError, NotFoundError } from '@/server/auth/errors';

import { type ActionFailure, runMemberAction } from '../../_lib/member-action';

const NO_PERMISSION = 'Só o dono do hotel pode conectar ou desconectar o Mercado Pago.';
const GENERIC = 'Não foi possível falar com o Mercado Pago agora. Espere um pouco e tente de novo.';
const PAGE = 'configuracoes/pagamentos';

// As actions não leem formulário: o estado anterior e o FormData que o `useActionState`
// passa depois do slug são ignorados.

function translate(error: unknown, at: number): ActionFailure {
  if (error instanceof ForbiddenError || error instanceof NotFoundError) {
    return { ok: false, at, error: NO_PERMISSION };
  }
  if (error instanceof TestAccountUnavailableError) {
    return { ok: false, at, error: 'A conta de teste não está disponível neste ambiente.' };
  }
  console.error('pagamentos action: falha inesperada', error instanceof Error ? error.name : error);
  return { ok: false, at, error: GENERIC };
}

async function run(
  tenantSlug: string,
  success: string,
  work: (h: Headers) => Promise<unknown>,
): Promise<ActionResult> {
  const result = await runMemberAction(
    tenantSlug,
    { permission: 'payments.connect', denied: NO_PERMISSION, page: PAGE },
    work,
    translate,
  );
  if (!result.ok) return result;
  revalidatePath(`/${tenantSlug}/${PAGE}`);
  return { ok: true, at: result.at, message: success };
}

/** Conecta a conta de vendedor de teste do Mercado Pago (só fora de produção). Só o dono. */
export async function connectTestAccountAction(tenantSlug: string): Promise<ActionResult> {
  return run(tenantSlug, 'Conta de teste do Mercado Pago conectada.', (h) =>
    connectTestAccount(h, tenantSlug),
  );
}

/** Desconecta a conta do Mercado Pago e encerra os Pix abertos. Só o dono. */
export async function disconnectAction(tenantSlug: string): Promise<ActionResult> {
  return run(tenantSlug, 'Mercado Pago desconectado.', (h) => disconnect(h, tenantSlug));
}
