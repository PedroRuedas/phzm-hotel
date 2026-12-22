import type { EmailMessage } from '@/server/email/email';
import { escapeHtml } from '@/server/email/escape';

export const RESET_PASSWORD_SUBJECT = 'Redefinir sua senha do Phzm Hotel';

/**
 * E-mail de redefinição de senha (mesmo molde do convite). O link aponta para a página
 * `/redefinir-senha` do app, montado a partir do token: a `url` padrão do Better Auth passa por
 * `/api/auth/reset-password/...`, que é 404 (allowlist de `http-allowlist.ts`).
 */
export function buildResetPasswordEmail(params: {
  to: string;
  appUrl: string;
  token: string;
  replyTo?: string;
}): EmailMessage {
  const link = `${params.appUrl}/redefinir-senha?token=${encodeURIComponent(params.token)}`;
  const text = [
    'Recebemos um pedido para redefinir a senha da sua conta no Phzm Hotel.',
    '',
    `Para criar uma senha nova, acesse: ${link}`,
    '',
    'O link vale por 1 hora e só pode ser usado uma vez.',
    'Se não foi você, ignore este e-mail. Sua senha continua a mesma.',
  ].join('\n');
  const safeLink = escapeHtml(link);
  const html = `<p>Recebemos um pedido para redefinir a senha da sua conta no Phzm Hotel.</p>
<p><a href="${safeLink}">Criar uma senha nova</a></p>
<p>Ou copie este endereço: ${safeLink}</p>
<p>O link vale por 1 hora e só pode ser usado uma vez.</p>
<p>Se não foi você, ignore este e-mail. Sua senha continua a mesma.</p>`;
  return {
    to: params.to,
    subject: RESET_PASSWORD_SUBJECT,
    html,
    text,
    ...(params.replyTo ? { replyTo: params.replyTo } : {}),
  };
}
