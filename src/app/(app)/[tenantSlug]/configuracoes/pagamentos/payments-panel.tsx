'use client';

import { CircleAlert, CircleCheck, CircleDashed, ExternalLink } from 'lucide-react';
import { useState } from 'react';

import { FormAlert } from '@/components/form/form-alert';
import { SubmitButton } from '@/components/form/submit-button';
import { useActionForm } from '@/components/form/use-action-form';
import { Button } from '@/components/ui/button';
import type { ConnectionStatusView } from '@/modules/payments/connection';

import { connectTestAccountAction, disconnectAction } from './actions';

export interface PaymentsPanelView {
  status: ConnectionStatusView;
  nickname: string | null;
  mpUserId: string | null;
  liveMode: boolean;
  canManage: boolean;
  connectAvailable: boolean;
  testAccountAvailable: boolean;
  expiresLabel: string | null;
}

function StatusLine({ view }: { view: PaymentsPanelView }) {
  if (view.status === 'CONNECTED') {
    return (
      <p className="flex items-center gap-2 text-lg font-semibold text-primary">
        <CircleCheck aria-hidden="true" className="size-5 shrink-0" />
        {view.liveMode ? 'Conectado' : 'Conectado (conta de teste)'}
      </p>
    );
  }
  if (view.status === 'NEEDS_RECONNECT') {
    return (
      <p className="flex items-center gap-2 text-lg font-semibold text-destructive">
        <CircleAlert aria-hidden="true" className="size-5 shrink-0" />
        Precisa conectar de novo
      </p>
    );
  }
  return (
    <p className="flex items-center gap-2 text-lg font-semibold text-muted-foreground">
      <CircleDashed aria-hidden="true" className="size-5 shrink-0" />
      Não conectado
    </p>
  );
}

export function PaymentsPanel({
  tenantSlug,
  view,
  error,
  justConnected,
}: {
  tenantSlug: string;
  view: PaymentsPanelView;
  error: string | null;
  justConnected: boolean;
}) {
  const connected = view.status === 'CONNECTED';
  return (
    <section
      aria-labelledby="secao-mercado-pago"
      className="flex flex-col gap-5 rounded-2xl border border-border bg-card p-5 sm:p-7"
    >
      <div className="flex flex-col gap-1">
        <h2 id="secao-mercado-pago" className="text-xl font-semibold tracking-tight">
          Mercado Pago
        </h2>
        <p className="text-sm text-muted-foreground">
          Com a conta conectada, o hóspede paga o sinal por Pix na própria página da reserva, e a
          reserva se confirma sozinha quando o pagamento cai.
        </p>
      </div>

      {error ? <FormAlert>{error}</FormAlert> : null}
      {justConnected ? (
        <p role="status" className="text-sm">
          Tudo certo: a conta do Mercado Pago está conectada.
        </p>
      ) : null}

      <div className="flex flex-col gap-1.5">
        <StatusLine view={view} />
        {connected || view.status === 'NEEDS_RECONNECT' ? (
          <dl className="grid gap-x-4 gap-y-1 text-sm sm:grid-cols-[auto_1fr]">
            {view.nickname ? (
              <>
                <dt className="text-muted-foreground">Conta</dt>
                <dd>{view.nickname}</dd>
              </>
            ) : null}
            {view.mpUserId ? (
              <>
                <dt className="text-muted-foreground">ID no Mercado Pago</dt>
                <dd>{view.mpUserId}</dd>
              </>
            ) : null}
            {connected && view.expiresLabel ? (
              <>
                <dt className="text-muted-foreground">Autorização válida até</dt>
                <dd>{view.expiresLabel}</dd>
              </>
            ) : null}
          </dl>
        ) : null}
        {view.status === 'NEEDS_RECONNECT' ? (
          <p className="text-sm text-muted-foreground">
            O Mercado Pago deixou de aceitar a autorização. Enquanto isso, o hóspede vê a chave Pix
            manual (se houver) e a confirmação volta a ser feita pela recepção.
          </p>
        ) : null}
      </div>

      {view.canManage ? (
        <OwnerControls tenantSlug={tenantSlug} view={view} />
      ) : (
        <p className="text-sm text-muted-foreground">
          Só o dono do hotel pode conectar ou desconectar o Mercado Pago.
        </p>
      )}
    </section>
  );
}

function OwnerControls({ tenantSlug, view }: { tenantSlug: string; view: PaymentsPanelView }) {
  const connected = view.status === 'CONNECTED';
  return (
    <div className="flex flex-col gap-4 border-t border-border pt-5">
      {!connected ? (
        view.connectAvailable ? (
          <div className="flex flex-wrap gap-3">
            <Button asChild className="min-h-11">
              {/* Link comum (não <Link>): a rota responde com o redirect para o Mercado Pago. */}
              <a href={`/api/mp/connect?slug=${encodeURIComponent(tenantSlug)}`}>
                <ExternalLink aria-hidden="true" />
                {view.status === 'NEEDS_RECONNECT'
                  ? 'Conectar Mercado Pago de novo'
                  : 'Conectar Mercado Pago'}
              </a>
            </Button>
            {view.testAccountAvailable ? <TestAccountForm tenantSlug={tenantSlug} /> : null}
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            <p className="text-sm text-muted-foreground">
              A conexão com o Mercado Pago ainda não está disponível neste servidor.
            </p>
            {view.testAccountAvailable ? <TestAccountForm tenantSlug={tenantSlug} /> : null}
          </div>
        )
      ) : (
        <DisconnectForm tenantSlug={tenantSlug} />
      )}
    </div>
  );
}

function TestAccountForm({ tenantSlug }: { tenantSlug: string }) {
  const { formProps, pending, formAlert } = useActionForm(
    connectTestAccountAction.bind(null, tenantSlug),
  );
  return (
    <form {...formProps} aria-label="Conta de teste" className="flex flex-col gap-2">
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
      <SubmitButton
        pending={pending}
        pendingLabel="Conectando…"
        variant="outline"
        className="min-h-11"
      >
        Usar conta de teste
      </SubmitButton>
    </form>
  );
}

function DisconnectForm({ tenantSlug }: { tenantSlug: string }) {
  const [confirming, setConfirming] = useState(false);
  const { formProps, pending, formAlert } = useActionForm(disconnectAction.bind(null, tenantSlug), {
    onSuccess: () => setConfirming(false),
  });
  if (!confirming) {
    return (
      <div>
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          onClick={() => setConfirming(true)}
        >
          Desconectar
        </Button>
      </div>
    );
  }
  return (
    <form {...formProps} aria-label="Desconectar o Mercado Pago" className="flex flex-col gap-3">
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
      <p className="text-sm">
        Desconectar cancela os Pix que ainda estão esperando pagamento. As reservas continuam, e o
        hóspede passa a ver a chave Pix manual, se houver. Quer mesmo desconectar?
      </p>
      <div className="flex flex-wrap gap-3">
        <SubmitButton
          pending={pending}
          pendingLabel="Desconectando…"
          variant="destructive"
          className="min-h-11"
        >
          Sim, desconectar
        </SubmitButton>
        <Button
          type="button"
          variant="ghost"
          className="min-h-11"
          disabled={pending}
          onClick={() => setConfirming(false)}
        >
          Voltar
        </Button>
      </div>
    </form>
  );
}
