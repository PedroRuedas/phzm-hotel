import { sendTenantMessages, type SendContext } from '@/modules/messages/send';
import { getWhatsAppClient } from '@/modules/whatsapp/api/get-client';
import { ownerQuery, type OwnerQuery } from '@/server/db/owner';
import { getEmailSender, type EmailSender } from '@/server/email/email';

import type { JobDeps } from '../boss';
import { reportJobError } from '../sentry';

const QUEUE = 'messages.send';

export type MessagesSendResult = { sent: number; failed: number; cancelled: number };

/** Remetente de e-mail resolvido só na hora de enviar (sem e-mail na fila, nada é exigido). */
const lazyEmailSender: EmailSender = {
  send: (msg) => getEmailSender().send(msg),
};

/** Só o código vai ao Sentry, num erro novo: nunca telefone, e-mail ou parâmetros. */
function alert(code: string): void {
  console.error(JSON.stringify({ event: 'messages.send_alert', code }));
  reportJobError(QUEUE, new Error(code));
}

/**
 * `messages.send` (a cada minuto, §5.5.7): envia a caixa de saída de cada hotel. A conexão owner
 * só descobre os hotéis (`select id from tenant`); a leitura e a escrita do `message_log` rodam
 * em `withTenant` (a tabela não tem política para o owner). Erro inesperado num hotel vai para o
 * log (só o código) e não para os outros. `UNAUTHORIZED` da Meta bloqueia só o WhatsApp no resto
 * da passada (as linhas voltam à fila sem gastar a tentativa) com um alerta por passada; o e-mail
 * de todos os hotéis continua saindo (§5.5.4: canal paralelo, aviso da reserva).
 */
export async function runMessagesSend(
  deps: JobDeps,
  ownerDb: OwnerQuery = ownerQuery(),
): Promise<MessagesSendResult> {
  const whatsapp = deps.whatsapp === undefined ? getWhatsAppClient() : deps.whatsapp;
  const email = deps.email ?? lazyEmailSender;
  const now = deps.now();
  const result: MessagesSendResult = { sent: 0, failed: 0, cancelled: 0 };
  const { rows } = await ownerDb.query<{ id: string }>('select id from tenant order by id');
  // Um contexto para a passada: `whatsappBlocked` ligado num hotel vale para os seguintes.
  const ctx: SendContext = { whatsapp, email, now, whatsappBlocked: false };
  let unauthorizedAlerted = false;
  for (const { id: tenantId } of rows) {
    try {
      const r = await sendTenantMessages(tenantId, ctx);
      result.sent += r.sent;
      result.failed += r.failed;
      result.cancelled += r.cancelled;
      for (const code of r.alerts) alert(code);
      if (r.unauthorized && !unauthorizedAlerted) {
        unauthorizedAlerted = true;
        alert('WA_UNAUTHORIZED');
      }
    } catch {
      console.error(
        JSON.stringify({ event: 'messages.send_failed', tenantId, code: 'UNEXPECTED' }),
      );
    }
  }
  return result;
}
