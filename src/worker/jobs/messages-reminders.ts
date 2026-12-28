import { queueTenantReminders } from '@/modules/messages/reminders';
import { ownerQuery, type OwnerQuery } from '@/server/db/owner';

import type { JobDeps } from '../boss';

export type MessagesRemindersResult = { queued: number };

/**
 * `messages.reminders` (de hora em hora, no minuto 5, §5.5.7): o lembrete de chegada (ou o link
 * da ficha) e a avaliação pós-estadia de cada hotel, a partir das 10h locais. A conexão owner só
 * descobre os hotéis (`select id from tenant`); o resto roda em `withTenant`. Erro inesperado
 * num hotel vai para o log (só o código) e não para os outros. Só grava a caixa de saída: quem
 * envia é o `messages.send`.
 */
export async function runMessagesReminders(
  deps: JobDeps,
  ownerDb: OwnerQuery = ownerQuery(),
): Promise<MessagesRemindersResult> {
  const now = deps.now();
  const { rows } = await ownerDb.query<{ id: string }>('select id from tenant order by id');
  let queued = 0;
  for (const { id: tenantId } of rows) {
    try {
      queued += await queueTenantReminders(tenantId, now);
    } catch {
      console.error(
        JSON.stringify({ event: 'messages.reminders_failed', tenantId, code: 'UNEXPECTED' }),
      );
    }
  }
  return { queued };
}
