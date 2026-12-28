import { Resend } from 'resend';

import { getEnv } from '@/env';

export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
  /**
   * Vai ao Resend como header `Idempotency-Key` (vale 24 h, até 256 caracteres): o reenvio da
   * mesma linha do `message_log` (a volta de `SENDING` para `QUEUED`) não repete o e-mail.
   */
  idempotencyKey?: string;
}

export interface EmailSender {
  send(msg: EmailMessage): Promise<void>;
}

/** Caixa de saída do remetente de console; os testes leem e limpam este array. */
export const sentEmails: EmailMessage[] = [];

const consoleSender: EmailSender = {
  async send(msg) {
    sentEmails.push(msg);
    console.info(`[email] para=${msg.to} assunto="${msg.subject}"`);
  },
};

function createResendSender(apiKey: string, from: string): EmailSender {
  const resend = new Resend(apiKey);
  return {
    async send(msg) {
      const { error } = await resend.emails.send(
        { from, to: msg.to, subject: msg.subject, html: msg.html, text: msg.text },
        msg.idempotencyKey ? { idempotencyKey: msg.idempotencyKey } : {},
      );
      if (error) throw new Error(`Falha ao enviar e-mail: ${error.message}`);
    },
  };
}

/** Resend quando há RESEND_API_KEY; senão, console (desenvolvimento e testes). */
export function getEmailSender(): EmailSender {
  const env = getEnv();
  if (env.RESEND_API_KEY) return createResendSender(env.RESEND_API_KEY, env.EMAIL_FROM);
  if (process.env.NODE_ENV === 'production') {
    throw new Error('RESEND_API_KEY é obrigatória em produção (e-mails não podem ir ao console).');
  }
  return consoleSender;
}
