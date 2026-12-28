/**
 * Botão "Avaliar" do aviso `pos_estadia_avaliacao` (spec 5B §5.5.3): a base do botão fica aprovada
 * na Meta (`<APP_URL>/avaliar/`) e o sufixo é o slug do hotel; a rota pública
 * `/avaliar/<hotel>` redireciona para o `reviewUrl` do hotel, que pode estar em qualquer domínio
 * (Google, TripAdvisor).
 *
 * Sem sessão: o slug vira id pela função SECURITY DEFINER `tenant_id_by_slug` e a configuração é
 * lida em `withTenant`. Desligada, sem link, hotel inexistente ou slug fora do formato dão o mesmo
 * `null` (404).
 */
import { tenantIdBySlug } from '@/modules/booking/public-search';
import { getMessageSettings } from '@/modules/settings/settings';
import { withTenant } from '@/server/db/tenant';

/** O link de avaliação do hotel, só com a avaliação ligada e um link `https://`; senão `null`. */
export async function reviewRedirectUrl(slug: string): Promise<string | null> {
  const tenantId = await tenantIdBySlug(slug);
  if (!tenantId) return null;
  const settings = await withTenant(tenantId, (tx) => getMessageSettings(tx, tenantId));
  if (!settings.reviewEnabled || !settings.reviewUrl) return null;
  // O serviço só grava `https://`; um valor antigo ou mexido à mão não vira redirecionamento.
  return settings.reviewUrl.startsWith('https://') ? settings.reviewUrl : null;
}
