/**
 * Moldura da action da Governança: `housekeeping.update`, leitura do formulário e tradução
 * dos erros para frases da tela. Fora do `actions.ts` (que só exporta actions).
 */
import { revalidatePath } from 'next/cache';
import { ZodError } from 'zod';

import type { ActionResult } from '@/lib/action-result';
import {
  InvalidRoomStatusChangeError,
  type SetRoomStatusInput,
} from '@/modules/housekeeping/status';
import { ForbiddenError, NotFoundError } from '@/server/auth/errors';

import { type ActionFailure, runMemberAction } from '../../_lib/member-action';

export const NO_HOUSEKEEPING = 'Você não tem permissão para mudar o status dos quartos.';
const GENERIC = 'Não foi possível mudar o quarto agora. Tente de novo.';
const BAD_ROOM = 'Não encontramos esse quarto. Atualize a tela.';
const REASON = 'Conte o motivo da manutenção, de 3 a 120 caracteres.';

export function translateHousekeepingError(error: unknown, at: number): ActionFailure {
  if (error instanceof InvalidRoomStatusChangeError) {
    return { ok: false, at, error: error.message, fieldErrors: { reason: error.message } };
  }
  if (error instanceof ZodError) {
    const reasonIssue = error.issues.some((issue) => issue.path[0] === 'reason');
    if (reasonIssue) return { ok: false, at, error: REASON, fieldErrors: { reason: REASON } };
    return { ok: false, at, error: BAD_ROOM };
  }
  if (error instanceof NotFoundError) return { ok: false, at, error: BAD_ROOM };
  if (error instanceof ForbiddenError) return { ok: false, at, error: NO_HOUSEKEEPING };
  console.error('governanca: falha inesperada', error);
  return { ok: false, at, error: GENERIC };
}

const STATUSES = ['CLEAN', 'DIRTY', 'CLEANING', 'MAINTENANCE'] as const;

/** `roomId`, `to` e, na manutenção, `reason`. Valor desconhecido segue e o Zod do serviço recusa. */
export function readRoomStatus(form: FormData): SetRoomStatusInput {
  const get = (name: string) => {
    const value = form.get(name);
    return typeof value === 'string' ? value.trim() : '';
  };
  const to = get('to');
  const reason = get('reason');
  return {
    roomId: get('roomId'),
    to: (STATUSES as readonly string[]).includes(to) ? (to as SetRoomStatusInput['to']) : 'DIRTY',
    ...(reason ? { reason } : {}),
  };
}

export async function runHousekeepingAction<T>(
  tenantSlug: string,
  work: (requestHeaders: Headers) => Promise<T>,
): Promise<ActionResult> {
  const result = await runMemberAction(
    tenantSlug,
    { permission: 'housekeeping.update', denied: NO_HOUSEKEEPING, page: 'governanca' },
    work,
    translateHousekeepingError,
  );
  if (!result.ok) return result;
  revalidatePath(`/${tenantSlug}/governanca`);
  revalidatePath(`/${tenantSlug}`);
  revalidatePath(`/${tenantSlug}/mapa`);
  return { ok: true, at: result.at, message: 'Status do quarto atualizado.' };
}
