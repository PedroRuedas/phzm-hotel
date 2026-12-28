import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Link from 'next/link';
import { notFound } from 'next/navigation';

import { Button } from '@/components/ui/button';
import { ROLE_LABELS_PT } from '@/modules/invitations/invitation-email';
import { getInvitationPreview } from '@/modules/invitations/invitation-preview';
import { requireSession } from '@/server/auth/session';

import { AcceptForm } from './accept-form';
import { signOutToInviteAction } from './actions';

export const metadata: Metadata = {
  title: 'Convite para a equipe',
  robots: { index: false },
};

async function sessionEmail(): Promise<string | null> {
  try {
    return (await requireSession(await headers())).email.toLowerCase();
  } catch {
    return null;
  }
}

export default async function InvitationPage({ params }: PageProps<'/convite/[id]'>) {
  const { id } = await params;
  const preview = await getInvitationPreview(id);
  if (!preview) notFound();

  if (preview.state !== 'pending') {
    return (
      <div className="flex flex-col gap-6">
        <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">
          {preview.state === 'expired' ? 'Este convite expirou' : 'Este convite já foi usado'}
        </h1>
        <p className="text-base text-muted-foreground">
          {preview.state === 'expired'
            ? `Convites valem por 7 dias. Peça um novo a quem administra ${preview.hotelName}.`
            : 'Se você já aceitou, é só entrar com a sua conta.'}
        </p>
        <Button asChild size="lg" className="w-full">
          <Link href="/entrar">Ir para o login</Link>
        </Button>
      </div>
    );
  }

  const signedInAs = await sessionEmail();
  const invitedEmail = preview.email.toLowerCase();
  const roleLabel = ROLE_LABELS_PT[preview.role];

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-2">
        <p className="text-sm font-medium text-muted-foreground">Convite para a equipe</p>
        <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">{preview.hotelName}</h1>
        <p className="text-base text-muted-foreground">
          Você foi convidado como{' '}
          <strong className="font-semibold text-foreground">{roleLabel}</strong>
          {signedInAs === null
            ? preview.hasAccount
              ? '. Entre com sua senha para aceitar.'
              : '. Crie sua senha para aceitar.'
            : '.'}
        </p>
      </header>

      {signedInAs === null ? (
        <AcceptForm
          invitationId={preview.invitationId}
          email={preview.email}
          mode={preview.hasAccount ? 'signin' : 'signup'}
        />
      ) : signedInAs === invitedEmail ? (
        <AcceptForm invitationId={preview.invitationId} email={preview.email} mode="accept" />
      ) : (
        <div className="flex flex-col gap-5">
          <p className="rounded-lg border border-warning bg-warning-soft px-4 py-3 text-sm text-warning-foreground dark:text-foreground">
            Você está conectado como <strong>{signedInAs}</strong>, mas o convite é para{' '}
            <strong>{preview.email}</strong>. Saia e entre com o e-mail convidado.
          </p>
          <form action={signOutToInviteAction.bind(null, preview.invitationId)}>
            <Button type="submit" variant="outline" size="lg" className="w-full">
              Sair desta conta
            </Button>
          </form>
        </div>
      )}

      {/* Só informa: o contrato é com o hotel, aceito pelo Dono (sem caixa, sem gravação). */}
      <p className="text-sm text-muted-foreground">
        Ao entrar, você usa o sistema sob os{' '}
        <Link href="/termos" className="font-medium text-foreground underline underline-offset-4">
          Termos de uso
        </Link>{' '}
        e a{' '}
        <Link
          href="/privacidade"
          className="font-medium text-foreground underline underline-offset-4"
        >
          Política de privacidade
        </Link>{' '}
        do Phzm Hotel.
      </p>
    </div>
  );
}
