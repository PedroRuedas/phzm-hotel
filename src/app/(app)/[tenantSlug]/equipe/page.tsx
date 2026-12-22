import { MailCheck } from 'lucide-react';
import type { Metadata } from 'next';

import { redirectIfTermsPending } from '@/app/(app)/[tenantSlug]/_lib/terms-gate';
import { ROLE_LABELS_PT } from '@/modules/invitations/invitation-email';
import { listTeam } from '@/modules/team/team';
import { type Role, ROLES, can } from '@/server/auth/permissions';
import { getTenantContext, hotelDisplayName } from '@/server/tenant-context';

import { InviteForm } from './invite-form';

export async function generateMetadata({
  params,
}: PageProps<'/[tenantSlug]/equipe'>): Promise<Metadata> {
  const { tenantSlug } = await params;
  const ctx = await getTenantContext(tenantSlug);
  return { title: `Equipe · ${hotelDisplayName(ctx)}` };
}

const EXPIRES_FORMAT = new Intl.DateTimeFormat('pt-BR', {
  day: 'numeric',
  month: 'short',
  timeZone: 'America/Sao_Paulo',
});

function RoleTag({ role }: { role: Role }) {
  return (
    <span className="inline-flex h-7 items-center rounded-full bg-secondary px-3 text-sm font-medium whitespace-nowrap text-secondary-foreground">
      {ROLE_LABELS_PT[role]}
    </span>
  );
}

export default async function TeamPage({ params }: PageProps<'/[tenantSlug]/equipe'>) {
  const { tenantSlug } = await params;
  // getTenantContext já validou sessão e vínculo; tenantId vem de requireMembership.
  const ctx = await getTenantContext(tenantSlug);
  await redirectIfTermsPending(ctx);
  const { members, invitations } = await listTeam(ctx.tenantId);
  const canManage = can(ctx.role, 'members.manage');
  const invitableRoles = ROLES.filter(
    (role) => role !== 'owner' || can(ctx.role, 'members.manage_owner'),
  ).map((role) => ({ value: role, label: ROLE_LABELS_PT[role] }));

  return (
    <div className="flex flex-col gap-10">
      <header className="flex flex-col gap-1.5">
        <h1 className="text-4xl font-semibold tracking-tight sm:text-5xl">Equipe</h1>
        <p className="text-base text-muted-foreground">
          Quem trabalha em {ctx.tenant.name} e o que cada um pode fazer.
        </p>
      </header>

      {canManage ? (
        <section
          aria-labelledby="convidar-titulo"
          className="flex flex-col gap-4 rounded-2xl border border-border bg-card p-5 sm:p-7"
        >
          <div className="flex flex-col gap-1">
            <h2 id="convidar-titulo" className="text-xl font-semibold tracking-tight">
              Convidar alguém
            </h2>
            <p className="text-sm text-muted-foreground">
              A pessoa recebe um e-mail com o link do convite, válido por 7 dias.
            </p>
          </div>
          <InviteForm tenantSlug={tenantSlug} roles={invitableRoles} />
        </section>
      ) : null}

      <section aria-labelledby="membros-titulo" className="flex flex-col gap-4">
        <h2 id="membros-titulo" className="text-xl font-semibold tracking-tight">
          Pessoas na equipe{' '}
          <span className="font-sans text-base font-normal text-muted-foreground">
            ({members.length})
          </span>
        </h2>
        <div className="overflow-hidden rounded-2xl border border-border bg-card">
          <table className="w-full text-left text-[0.9375rem]">
            <thead className="bg-muted/60 text-sm text-muted-foreground">
              <tr>
                <th scope="col" className="px-4 py-3 font-medium sm:px-5">
                  Nome
                </th>
                <th scope="col" className="hidden px-4 py-3 font-medium sm:table-cell">
                  E-mail
                </th>
                <th scope="col" className="px-4 py-3 text-right font-medium sm:px-5">
                  Papel
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {members.map((member) => (
                <tr key={member.memberId}>
                  <td className="px-4 py-3.5 sm:px-5">
                    <span className="font-medium">{member.name}</span>
                    {member.userId === ctx.userId ? (
                      <span className="text-sm text-muted-foreground"> (você)</span>
                    ) : null}
                    <span className="block truncate text-sm text-muted-foreground sm:hidden">
                      {member.email}
                    </span>
                  </td>
                  <td className="hidden px-4 py-3.5 text-muted-foreground sm:table-cell">
                    {member.email}
                  </td>
                  <td className="px-4 py-3.5 text-right sm:px-5">
                    <RoleTag role={member.role} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* E-mails de convites pendentes: só para quem administra a equipe. */}
      {canManage ? (
        <section aria-labelledby="convites-titulo" className="flex flex-col gap-4">
          <h2 id="convites-titulo" className="text-xl font-semibold tracking-tight">
            Convites pendentes
          </h2>
          {invitations.length === 0 ? (
            <p className="flex items-center gap-2.5 rounded-2xl border border-dashed border-input/60 px-5 py-5 text-sm text-muted-foreground">
              <MailCheck aria-hidden="true" className="size-5 shrink-0" strokeWidth={1.75} />
              Nenhum convite esperando resposta.
            </p>
          ) : (
            <ul className="flex flex-col gap-2">
              {invitations.map((invitation) => (
                <li
                  key={invitation.invitationId}
                  className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-xl border border-border bg-card px-4 py-3.5 sm:px-5"
                >
                  <div className="min-w-0">
                    <p className="truncate font-medium">{invitation.email}</p>
                    <p className="text-sm text-muted-foreground tabular-nums">
                      Aguardando resposta · vale até {EXPIRES_FORMAT.format(invitation.expiresAt)}
                    </p>
                  </div>
                  <RoleTag role={invitation.role} />
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : null}
    </div>
  );
}
