import type { Role } from '@/server/auth/permissions';
import type { EmailMessage } from '@/server/email/email';

/** Rótulos dos papéis em pt-BR (e-mail de convite e telas de equipe). */
export const ROLE_LABELS_PT: Record<Role, string> = {
  owner: 'Dono',
  manager: 'Gerente',
  front_desk: 'Recepção',
  housekeeping: 'Limpeza',
};

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

export function buildInvitationEmail(params: {
  to: string;
  hotelName: string;
  role: Role;
  invitationId: string;
  appUrl: string;
}): EmailMessage {
  const roleLabel = ROLE_LABELS_PT[params.role];
  const link = `${params.appUrl}/convite/${params.invitationId}`;
  const subject = `Você foi convidado para ${params.hotelName} no Phzm Hotel`;
  const text = [
    `Você foi convidado para ${params.hotelName} no Phzm Hotel, como ${roleLabel}.`,
    '',
    `Para aceitar o convite, acesse: ${link}`,
    '',
    'O convite vale por 7 dias.',
  ].join('\n');
  const html = `<p>Você foi convidado para <strong>${escapeHtml(params.hotelName)}</strong> no Phzm Hotel, como ${escapeHtml(roleLabel)}.</p>
<p><a href="${link}">Aceitar convite</a></p>
<p>Ou copie este endereço: ${link}</p>
<p>O convite vale por 7 dias.</p>`;
  return { to: params.to, subject, html, text };
}
