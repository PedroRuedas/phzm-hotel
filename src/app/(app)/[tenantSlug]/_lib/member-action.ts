/**
 * Moldura de toda Server Action do hotel (fora de `actions.ts`, que só pode exportar
 * actions): recusa sem a permissão antes de ler qualquer campo, roda o serviço (que
 * autoriza de novo e é a autoridade), deixa passar redirect/notFound do Next e traduz o
 * resto com `translate`, sem vazar erro cru. Os erros da assinatura (suspenso, restrito)
 * viram a mensagem deles aqui, para todos os módulos.
 */
import { headers } from 'next/headers';
import { redirect, unstable_rethrow } from 'next/navigation';

import type { ActionResult } from '@/lib/action-result';
import { SubscriptionRestrictedError, SubscriptionSuspendedError } from '@/modules/billing/gates';
import { ForbiddenError, NotFoundError, UnauthorizedError } from '@/server/auth/errors';
import type { Action } from '@/server/auth/permissions';
import { requireMembership } from '@/server/auth/session';

export type ActionFailure = Extract<ActionResult, { ok: false }>;
export type Guarded<T> = { ok: true; at: number; value: T } | ActionFailure;

export interface MemberGuard {
  permission: Action;
  /** Mensagem para quem não tem a permissão (ou hotel inexistente). */
  denied: string;
  /** Segmento da página da action (para voltar após o login), ex.: 'mapa'. */
  page: string;
}

export async function runMemberAction<T>(
  tenantSlug: string,
  guard: MemberGuard,
  work: (requestHeaders: Headers) => Promise<T>,
  translate: (error: unknown, at: number) => ActionFailure,
): Promise<Guarded<T>> {
  const requestHeaders = await headers();
  const at = Date.now();
  const back = `/${encodeURIComponent(tenantSlug)}/${guard.page}`;
  try {
    try {
      // Só a permissão: o serviço decide se a ação passa com o hotel suspenso (D4).
      await requireMembership(requestHeaders, tenantSlug, guard.permission, {
        allowWhenSuspended: true,
      });
    } catch (error) {
      if (error instanceof ForbiddenError || error instanceof NotFoundError) {
        return { ok: false, at, error: guard.denied };
      }
      throw error;
    }
    return { ok: true, at, value: await work(requestHeaders) };
  } catch (error) {
    // redirect/notFound/forbidden lançados dentro de `work` seguem para o Next, nunca viram erro.
    unstable_rethrow(error);
    // Sessão expirada no meio (guarda ou serviço): volta para o login.
    if (error instanceof UnauthorizedError) redirect(`/entrar?next=${encodeURIComponent(back)}`);
    // Portões da assinatura: a mensagem do erro é a que o usuário vê, em qualquer módulo.
    if (
      error instanceof SubscriptionSuspendedError ||
      error instanceof SubscriptionRestrictedError
    ) {
      return { ok: false, at, error: error.message };
    }
    return translate(error, at);
  }
}
