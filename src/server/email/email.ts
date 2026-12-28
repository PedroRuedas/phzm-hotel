import { Resend } from 'resend';

import { getEnv } from '@/env';
import { appUrlIsLocal } from '@/server/http/local-app-url';

export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
  /** Endereço de suporte (`EMAIL_REPLY_TO`); sem ele, o e-mail sai sem reply-to. */
  replyTo?: string;
  /** Chave de idempotência do Resend (o id da notificação). */
  idempotencyKey?: string;
}

export interface EmailSender {
  send(msg: EmailMessage): Promise<void>;
}

/** Caixa de saída do remetente de console; os testes leem e limpam este array. */
export const sentEmails: EmailMessage[] = [];

/** Só o domínio do destinatário: o endereço é dado pessoal e não vai para o log. */
function recipientDomain(to: string): string {
  const at = to.lastIndexOf('@');
  return at >= 0 ? to.slice(at + 1) : '?';
}

const consoleSender: EmailSender = {
  async send(msg) {
    sentEmails.push(msg);
    console.info(`[email] dominio=${recipientDomain(msg.to)} assunto="${msg.subject}"`);
  },
};

function createResendSender(apiKey: string, from: string): EmailSender {
  const resend = new Resend(apiKey);
  return {
    async send(msg) {
      const payload = {
        from,
        to: msg.to,
        subject: msg.subject,
        html: msg.html,
        text: msg.text,
        ...(msg.replyTo ? { replyTo: msg.replyTo } : {}),
      };
      const { error } = msg.idempotencyKey
        ? await resend.emails.send(payload, { idempotencyKey: msg.idempotencyKey })
        : await resend.emails.send(payload);
      if (error) throw new Error(`Falha ao enviar e-mail: ${error.message}`);
    },
  };
}

/**
 * Resend quando há RESEND_API_KEY; senão, console (desenvolvimento e testes). Em produção, o
 * console só vale com `EMAIL_CONSOLE=1` e `APP_URL` local (o build que o E2E sobe).
 */
export function getEmailSender(): EmailSender {
  const env = getEnv();
  if (env.RESEND_API_KEY) return createResendSender(env.RESEND_API_KEY, env.EMAIL_FROM);
  if (process.env.NODE_ENV === 'production') {
    if (env.EMAIL_CONSOLE === '1' && appUrlIsLocal()) return consoleSender;
    throw new Error('RESEND_API_KEY é obrigatória em produção (e-mails não podem ir ao console).');
  }
  return consoleSender;
}
