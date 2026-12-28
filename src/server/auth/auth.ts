import { randomUUID } from 'node:crypto';

import { betterAuth } from 'better-auth';
import { prismaAdapter } from 'better-auth/adapters/prisma';
import { nextCookies } from 'better-auth/next-js';
import { organization } from 'better-auth/plugins';

import { getEnv } from '@/env';
import { buildInvitationEmail } from '@/modules/invitations/invitation-email';
import { db } from '@/server/db/client';
import { getEmailSender } from '@/server/email/email';

import { ac, organizationRoles } from './access-control';
import { auditPasswordReset, revokePasswordResetTokens } from './password-reset-audit';
import type { Role } from './permissions';
import { buildResetPasswordEmail } from './reset-password-email';

export const MIN_PASSWORD_LENGTH = 10;

function createAuth() {
  const env = getEnv();
  return betterAuth({
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.BETTER_AUTH_URL,
    database: prismaAdapter(db, { provider: 'postgresql' }),
    // Todos os ids são UUID (organization.id precisa ser, pois é igual a tenant.id).
    advanced: { database: { generateId: () => randomUUID() } },
    emailAndPassword: {
      enabled: true,
      minPasswordLength: MIN_PASSWORD_LENGTH,
      autoSignIn: false,
      // Redefinição só pelas Server Actions de /esqueci-senha e /redefinir-senha: o HTTP do
      // Better Auth para isso segue 404 (allowlist). O link sai do token, não da `url` dele.
      resetPasswordTokenExpiresIn: 60 * 60,
      revokeSessionsOnPasswordReset: true,
      async sendResetPassword({ user, token }) {
        await auditPasswordReset(user.id, 'auth.password_reset_requested');
        await getEmailSender().send(
          buildResetPasswordEmail({
            to: user.email,
            appUrl: env.APP_URL,
            token,
            replyTo: env.EMAIL_REPLY_TO,
          }),
        );
      },
      async onPasswordReset({ user }) {
        // O Better Auth consome só o token usado; os outros links pedidos antes seguiriam valendo
        // até vencer. Redefinir a senha invalida todos os links de redefinição do usuário.
        await revokePasswordResetTokens(user.id);
        await auditPasswordReset(user.id, 'auth.password_reset_completed');
      },
    },
    // Organizations só nascem em registerHotel (com Tenant), nunca pela HTTP.
    // Convites e mudanças de membro só passam por wrappers auditados no servidor
    // (disabledPaths bloqueia só a HTTP; chamadas `auth.api` seguem funcionando).
    // A guarda principal é a allowlist de src/server/auth/http-allowlist.ts (todo o resto é 404);
    // esta lista é só defesa em profundidade. Nunca confie apenas nela.
    disabledPaths: [
      '/organization/create',
      '/organization/invite-member',
      '/organization/accept-invitation',
      '/organization/update-member-role',
      '/organization/remove-member',
      '/organization/cancel-invitation',
      '/organization/reject-invitation',
      '/organization/update',
      '/organization/delete',
      '/organization/leave',
      '/organization/set-active',
      '/organization/check-slug',
      '/organization/get-organization',
      '/organization/get-full-organization',
      '/organization/list',
      '/organization/get-invitation',
      '/organization/list-invitations',
      '/organization/list-user-invitations',
      '/organization/get-active-member',
      '/organization/get-active-member-role',
      '/organization/list-members',
      '/organization/has-permission',
    ],
    plugins: [
      organization({
        ac,
        roles: organizationRoles,
        creatorRole: 'owner',
        allowUserToCreateOrganization: false,
        // Excluir hotel é um job deliberado de offboarding (LGPD: anonimizar), nunca uma chamada de API.
        disableOrganizationDeletion: true,
        // Reenviar convite para um e-mail pendente cancela o anterior (permite tentar de novo se o e-mail falhou).
        cancelPendingInvitationsOnReInvite: true,
        // 7 dias (em segundos).
        invitationExpiresIn: 60 * 60 * 24 * 7,
        // Ids são UUID aleatórios (não adivinháveis) e o convite exige o e-mail
        // do destinatário; sem isto o Better Auth exigiria e-mail verificado,
        // pois enxerga o generateId customizado como "não opaco".
        requireEmailVerificationOnInvitation: false,
        async sendInvitationEmail(data) {
          await getEmailSender().send(
            buildInvitationEmail({
              to: data.email,
              hotelName: data.organization.name,
              role: data.role as Role, // inviteMember já validou o papel com Zod
              invitationId: data.id,
              appUrl: env.APP_URL,
              replyTo: env.EMAIL_REPLY_TO,
            }),
          );
        },
      }),
      // Deve ser o último plugin (exigência do Better Auth): grava cookies em Server Actions.
      nextCookies(),
    ],
  });
}

export type Auth = ReturnType<typeof createAuth>;

let instance: Auth | undefined;

/** Instância preguiçosa: importar o módulo (build, testes) não exige as variáveis. */
export function getAuth(): Auth {
  instance ??= createAuth();
  return instance;
}

export const auth: Auth = new Proxy({} as Auth, {
  get(_target, prop) {
    const real = getAuth();
    const value: unknown = Reflect.get(real, prop, real);
    return typeof value === 'function' ? value.bind(real) : value;
  },
});
