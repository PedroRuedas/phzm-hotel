import { createHmac } from 'node:crypto';

import { FakeFnrh } from '@/modules/fnrh/api/fake-client';
import { FakeWhatsApp } from '@/modules/whatsapp/api/fake-client';
import { closeOwner } from '@/server/db/owner';
import { db } from '@/server/db/client';
import type { EmailSender } from '@/server/email/email';
import { runFnrhSubmit } from '@/worker/jobs/fnrh-submit';
import { runMessagesSend } from '@/worker/jobs/messages-send';

/**
 * Passos de servidor das integrações para o E2E (Fase 5B), fora do processo do Playwright (que
 * não carrega o cliente do Prisma), no molde de `billing-helper.ts`. Rodado pelo spec com
 * `node --import tsx`; imprime JSON na última linha da saída padrão. Precisa de DATABASE_URL e
 * DATABASE_URL_OWNER do banco do E2E, `PAYMENTS_ENCRYPTION_KEY` do servidor e `WHATSAPP_FAKE=1`
 * com `APP_URL` local (o WhatsApp falso deste processo).
 *
 * - `run-messages-send`: roda uma passada do job `messages.send` (WhatsApp falso; e-mail num
 *   remetente que só conta, sem console nem Resend);
 * - `wa-status <messageId> <delivered|read>`: o corpo do webhook da Meta para o `wamid`
 *   `messageId` e o cabeçalho `X-Hub-Signature-256` assinado com `E2E_WA_SECRET`. O spec posta
 *   os dois em `/api/webhooks/whatsapp`;
 * - `run-fnrh-submit`: roda uma passada do job `fnrh.submit` com uma FNRH falsa própria deste
 *   processo (a conexão do hotel foi testada pela FNRH falsa do servidor; o envio só precisa de
 *   uma que aceite o registro).
 */
async function main(): Promise<unknown> {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'run-messages-send') {
    let emails = 0;
    const email: EmailSender = {
      async send() {
        emails += 1;
      },
    };
    const result = await runMessagesSend({ now: () => new Date(), email });
    return { ...result, emails };
  }
  if (command === 'run-fnrh-submit') {
    return runFnrhSubmit({ now: () => new Date(), fnrh: new FakeFnrh() });
  }
  if (command === 'wa-status') {
    const [messageId, status] = args;
    if (!messageId || (status !== 'delivered' && status !== 'read')) {
      throw new Error('Uso: wa-status <messageId> <delivered|read>');
    }
    const secret = process.env.E2E_WA_SECRET;
    if (!secret) throw new Error('E2E_WA_SECRET ausente');
    // Só monta o corpo do webhook (não gera `wamid`). Os envios do `run-messages-send` usam o
    // fake do processo (`getProcessFakeWhatsApp`), com ids numa faixa própria por processo.
    const fake = new FakeWhatsApp();
    const body = JSON.stringify(
      status === 'delivered' ? fake.deliver(messageId) : fake.read(messageId),
    );
    const signature = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
    return { body, signature };
  }
  throw new Error(`Comando desconhecido: ${command ?? '(nenhum)'}`);
}

main()
  .then(async (result) => {
    process.stdout.write(`${JSON.stringify(result)}\n`);
    await closeOwner();
    await db.$disconnect();
  })
  .catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
