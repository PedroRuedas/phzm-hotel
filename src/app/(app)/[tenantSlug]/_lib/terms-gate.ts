import { redirect } from 'next/navigation';

import { termsStatusFor } from '@/modules/billing/terms-acceptance';
import type { TenantContext } from '@/server/tenant-context';

/**
 * Reaceite dos termos (spec §5.8): o Dono de um hotel cujo último aceite é anterior à versão
 * vigente vai para `/{slug}/termos-atualizados`. Os outros papéis seguem (veem só a faixa), e
 * o papel é o do hotel da URL: quem é Dono num hotel e Recepção em outro só é levado no primeiro.
 *
 * Chamado por cada `page.tsx` do painel logo depois do `getTenantContext`, e não no layout: no
 * Next 16 o layout não roda de novo na navegação nem recebe o caminho. Fica fora de
 * `assinatura` e da própria `termos-atualizados` (sem laço); um teste de estrutura confere.
 * Com `loading.tsx` a resposta já começou, e o `redirect` sai como meta tag no cliente.
 */
export async function redirectIfTermsPending(
  ctx: Pick<TenantContext, 'tenantId' | 'role' | 'tenant'>,
  deps: { now?: () => Date } = {},
): Promise<void> {
  if (ctx.role !== 'owner') return;
  const now = (deps.now ?? (() => new Date()))();
  const status = await termsStatusFor(ctx.tenantId, ctx.role, now);
  if (status.pending) redirect(`/${ctx.tenant.slug}/termos-atualizados`);
}
