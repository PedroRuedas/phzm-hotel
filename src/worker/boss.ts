import { PgBoss } from 'pg-boss';

import type { FnrhClient } from '@/modules/fnrh/api/client';
import type { WhatsAppClient } from '@/modules/whatsapp/api/client';
import type { EmailSender } from '@/server/email/email';
import type { ObjectStorage } from '@/server/storage/storage';

import { runBillingTick } from './jobs/billing-tick';
import { runDocumentsPurge } from './jobs/documents-purge';
import { runExpireReservations } from './jobs/expire-reservations';
import { runFnrhDomainsRefresh } from './jobs/fnrh-domains-refresh';
import { runFnrhImportPrecheckins } from './jobs/fnrh-import-precheckins';
import { runFnrhSubmit } from './jobs/fnrh-submit';
import { runGuestsRetention } from './jobs/guests-retention';
import { runHeartbeat } from './jobs/heartbeat';
import { runIcalSync } from './jobs/ical-sync';
import { runMessagesReminders } from './jobs/messages-reminders';
import { runMessagesSend } from './jobs/messages-send';
import { runPaymentsSweep } from './jobs/payments-sweep';
import { runPurgeRateLimit } from './jobs/purge-rate-limit';
import { runRefreshMpTokens } from './jobs/refresh-mp-tokens';
import { reportJobError } from './sentry';

/** Filas do worker. As próximas fases adicionam as suas aqui. */
export const QUEUES = {
  heartbeat: 'system.heartbeat',
  purgeRateLimit: 'system.purge-rate-limit',
  expireReservations: 'reservations.expire',
  refreshMpTokens: 'payments.refresh-tokens',
  paymentsSweep: 'payments.sweep',
  icalSync: 'ical.sync',
  billingTick: 'billing.tick',
  documentsPurge: 'documents.purge',
  guestsRetention: 'guests.retention',
  messagesSend: 'messages.send',
  messagesReminders: 'messages.reminders',
  fnrhSubmit: 'fnrh.submit',
  fnrhDomainsRefresh: 'fnrh.domains-refresh',
  fnrhImportPrecheckins: 'fnrh.import-precheckins',
} as const;

/**
 * Dependências injetadas nos handlers: o relógio e os clientes externos. Ausente usa o padrão
 * do processo (`getStorage()`, `getWhatsAppClient()`, `getEmailSender()`, `getFnrhClient()`);
 * `null` = não configurado.
 */
export type JobDeps = {
  now: () => Date;
  storage?: ObjectStorage | null;
  whatsapp?: WhatsAppClient | null;
  email?: EmailSender;
  fnrh?: FnrhClient | null;
};

export type RegisterOptions = {
  /** Intervalo de polling dos workers, em segundos (mínimo 0.5). Padrão do pg-boss: 2. */
  pollingIntervalSeconds?: number;
};

/**
 * Cria o pg-boss no schema `pgboss`. Precisa da conexão owner: o pg-boss cria e
 * migra o próprio schema.
 */
export function createBoss(connectionString: string): PgBoss {
  return new PgBoss({ connectionString, schema: 'pgboss' });
}

/** Cria as filas, registra os workers e agenda os crons. Idempotente. */
export async function registerJobs(
  boss: PgBoss,
  deps: JobDeps,
  options: RegisterOptions = {},
): Promise<void> {
  // pg-boss 10+: a fila precisa existir antes de send/work/schedule.
  await boss.createQueue(QUEUES.heartbeat);
  // O pg-boss rejeita `pollingIntervalSeconds: undefined`; só passa se definido.
  const workOptions =
    options.pollingIntervalSeconds === undefined
      ? {}
      : { pollingIntervalSeconds: options.pollingIntervalSeconds };
  // Cada job que falha vai para o Sentry e continua falhando para o pg-boss (que tenta de novo).
  const work = (queue: string, run: () => Promise<unknown>) =>
    boss.work(queue, workOptions, async () => {
      try {
        await run();
      } catch (error) {
        reportJobError(queue, error);
        throw error;
      }
    });
  await work(QUEUES.heartbeat, () => runHeartbeat(deps));
  await boss.schedule(QUEUES.heartbeat, '* * * * *');

  await boss.createQueue(QUEUES.purgeRateLimit);
  await work(QUEUES.purgeRateLimit, () => runPurgeRateLimit(deps));
  await boss.schedule(QUEUES.purgeRateLimit, '0 * * * *');

  await boss.createQueue(QUEUES.expireReservations);
  await work(QUEUES.expireReservations, () => runExpireReservations(deps));
  await boss.schedule(QUEUES.expireReservations, '* * * * *');

  await boss.createQueue(QUEUES.refreshMpTokens);
  await work(QUEUES.refreshMpTokens, () => runRefreshMpTokens(deps));
  await boss.schedule(QUEUES.refreshMpTokens, '0 4 * * *');

  await boss.createQueue(QUEUES.paymentsSweep);
  await work(QUEUES.paymentsSweep, () => runPaymentsSweep(deps));
  await boss.schedule(QUEUES.paymentsSweep, '* * * * *');

  await boss.createQueue(QUEUES.icalSync);
  await work(QUEUES.icalSync, () => runIcalSync(deps));
  await boss.schedule(QUEUES.icalSync, '*/15 * * * *');

  // Assinatura: status do dia (no fuso de cada hotel) e cobranças vencidas.
  await boss.createQueue(QUEUES.billingTick);
  await work(QUEUES.billingTick, () => runBillingTick(deps));
  await boss.schedule(QUEUES.billingTick, '15 3 * * *');

  // Fotos de documento: órfãs, expurgo dos arquivos apagados e parâmetros de mensagens antigas.
  await boss.createQueue(QUEUES.documentsPurge);
  await work(QUEUES.documentsPurge, () => runDocumentsPurge(deps));
  await boss.schedule(QUEUES.documentsPurge, '*/15 * * * *');

  // Prazo das fotos de documento e os hashes de busca que faltam.
  await boss.createQueue(QUEUES.guestsRetention);
  await work(QUEUES.guestsRetention, () => runGuestsRetention(deps));
  await boss.schedule(QUEUES.guestsRetention, '30 4 * * *');

  // Caixa de saída dos avisos ao hóspede (WhatsApp e e-mail).
  await boss.createQueue(QUEUES.messagesSend);
  await work(QUEUES.messagesSend, () => runMessagesSend(deps));
  await boss.schedule(QUEUES.messagesSend, '* * * * *');

  // Lembrete de chegada e avaliação pós-estadia (a partir das 10h de cada hotel).
  await boss.createQueue(QUEUES.messagesReminders);
  await work(QUEUES.messagesReminders, () => runMessagesReminders(deps));
  await boss.schedule(QUEUES.messagesReminders, '5 * * * *');

  // Fila de envio das fichas ao governo (FNRH), com novas tentativas.
  await boss.createQueue(QUEUES.fnrhSubmit);
  await work(QUEUES.fnrhSubmit, () => runFnrhSubmit(deps));
  await boss.schedule(QUEUES.fnrhSubmit, '* * * * *');

  // Domínios oficiais da FNRH (cache global), com a credencial de qualquer hotel conectado.
  await boss.createQueue(QUEUES.fnrhDomainsRefresh);
  await work(QUEUES.fnrhDomainsRefresh, () => runFnrhDomainsRefresh(deps));
  await boss.schedule(QUEUES.fnrhDomainsRefresh, '0 5 * * *');

  // Pré-check-ins feitos no gov.br preenchendo o vazio da ficha dos hóspedes que casam.
  await boss.createQueue(QUEUES.fnrhImportPrecheckins);
  await work(QUEUES.fnrhImportPrecheckins, () => runFnrhImportPrecheckins(deps));
  await boss.schedule(QUEUES.fnrhImportPrecheckins, '*/30 * * * *');
}
