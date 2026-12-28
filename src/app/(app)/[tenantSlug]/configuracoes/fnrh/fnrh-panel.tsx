'use client';

import { CircleAlert, CircleCheck, CircleDashed, Info, ServerOff } from 'lucide-react';
import { useState } from 'react';

import { FormAlert } from '@/components/form/form-alert';
import { SubmitButton } from '@/components/form/submit-button';
import { TextField } from '@/components/form/text-field';
import { useActionForm } from '@/components/form/use-action-form';
import { Button } from '@/components/ui/button';
import type { FnrhConnectionStatusView } from '@/modules/fnrh/connection';

import {
  connectFnrhAction,
  disconnectFnrhAction,
  setFnrhAutoSubmitAction,
  testFnrhAction,
} from './actions';

export interface FnrhPanelView {
  available: boolean;
  environment: 'homologacao' | 'producao' | 'fake' | null;
  status: FnrhConnectionStatusView;
  userMasked: string | null;
  cpfLast4: string | null;
  autoSubmit: boolean;
  lastTestFailed: boolean;
  lastCheckedLabel: string | null;
  counters: {
    failed: number;
    blocked: number;
    imported: number;
    unmatched: number;
    ambiguous: number;
  };
  lastImportLabel: string | null;
  cnpj: string | null;
  cadastur: string | null;
}

const ENVIRONMENT: Record<NonNullable<FnrhPanelView['environment']>, string> = {
  homologacao: 'Homologação (ambiente de testes do governo)',
  producao: 'Produção',
  fake: 'Simulado (sem falar com o governo)',
};

const CPF_NOTICE = 'O CPF informado é enviado ao governo em cada ficha, como solicitante.';
const NEW_KEY_NOTICE = 'Gerar uma chave nova no sistema do governo invalida a anterior.';

function Card({
  id,
  title,
  hint,
  children,
}: {
  id: string;
  title: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <section
      aria-labelledby={id}
      className="flex flex-col gap-5 rounded-2xl border border-border bg-card p-5 sm:p-7"
    >
      <div className="flex flex-col gap-1">
        <h2 id={id} className="text-xl font-semibold tracking-tight">
          {title}
        </h2>
        {hint ? <p className="text-sm text-muted-foreground">{hint}</p> : null}
      </div>
      {children}
    </section>
  );
}

function Notice({ children }: { children: React.ReactNode }) {
  return (
    <p className="flex items-start gap-2 text-sm text-muted-foreground">
      <Info aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
      <span>{children}</span>
    </p>
  );
}

function StatusLine({ status }: { status: FnrhConnectionStatusView }) {
  if (status === 'CONNECTED') {
    return (
      <p className="flex items-center gap-2 text-lg font-semibold text-primary">
        <CircleCheck aria-hidden="true" className="size-5 shrink-0" />
        Conectado
      </p>
    );
  }
  if (status === 'NEEDS_RECONNECT') {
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

export function FnrhPanel({ tenantSlug, view }: { tenantSlug: string; view: FnrhPanelView }) {
  if (!view.available) {
    return (
      <Card id="secao-fnrh" title="FNRH Digital">
        <p className="flex items-start gap-2 text-[0.9375rem]">
          <ServerOff aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-muted-foreground" />
          <span>
            <strong className="font-semibold">
              Envio ao governo não disponível neste servidor.
            </strong>{' '}
            Enquanto isso, a ficha do hóspede continua guardada aqui, e a recepção preenche a FNRH
            no site do governo.
          </span>
        </p>
      </Card>
    );
  }

  if (view.status === 'NOT_CONNECTED') {
    return (
      <Card
        id="secao-fnrh"
        title="Conectar a FNRH Digital"
        hint="Com a conexão, a ficha de cada hóspede vai sozinha ao governo no check-in e na saída."
      >
        <StatusLine status={view.status} />
        <Steps />
        <ConnectForm tenantSlug={tenantSlug} view={view} submitLabel="Conectar" />
      </Card>
    );
  }

  const connected = view.status === 'CONNECTED';
  return (
    <>
      <Card id="secao-fnrh" title="FNRH Digital">
        <div className="flex flex-col gap-2">
          <StatusLine status={view.status} />
          {!connected ? (
            <p className="text-sm">
              O governo recusou a chave. Os envios ficam parados até você gerar uma chave nova e
              conectar de novo, logo abaixo.
            </p>
          ) : null}
          <dl className="grid gap-x-4 gap-y-1 text-sm sm:grid-cols-[auto_1fr]">
            <dt className="text-muted-foreground">Usuário</dt>
            <dd>{view.userMasked ?? 'Não foi possível ler'}</dd>
            {view.cpfLast4 ? (
              <>
                <dt className="text-muted-foreground">CPF do responsável</dt>
                <dd>termina em {view.cpfLast4}</dd>
              </>
            ) : null}
            {view.environment ? (
              <>
                <dt className="text-muted-foreground">Ambiente</dt>
                <dd>{ENVIRONMENT[view.environment]}</dd>
              </>
            ) : null}
            <dt className="text-muted-foreground">Último teste</dt>
            <dd>
              {view.lastCheckedLabel
                ? `${view.lastCheckedLabel}: ${view.lastTestFailed ? 'não passou' : 'passou'}`
                : 'Nenhum ainda'}
            </dd>
          </dl>
        </div>
        {connected ? <TestForm tenantSlug={tenantSlug} /> : null}
      </Card>

      {connected ? <AutoSubmitForm tenantSlug={tenantSlug} autoSubmit={view.autoSubmit} /> : null}

      <Card id="secao-fnrh-numeros" title="Envios e importações">
        <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-2 text-[0.9375rem]">
          <dt>Envios com erro</dt>
          <dd className="text-right font-semibold tabular-nums">{view.counters.failed}</dd>
          <dt>Envios parados</dt>
          <dd className="text-right font-semibold tabular-nums">{view.counters.blocked}</dd>
          <dt>Pré-check-ins importados do gov.br</dt>
          <dd className="text-right font-semibold tabular-nums">{view.counters.imported}</dd>
          <dt>Pré-check-ins sem reserva encontrada</dt>
          <dd className="text-right font-semibold tabular-nums">{view.counters.unmatched}</dd>
          <dt>Pré-check-ins com mais de uma reserva possível</dt>
          <dd className="text-right font-semibold tabular-nums">{view.counters.ambiguous}</dd>
        </dl>
        <p className="text-sm text-muted-foreground">
          {view.lastImportLabel
            ? `Última importação: ${view.lastImportLabel}.`
            : 'Nenhuma importação ainda.'}
        </p>
      </Card>

      <Card
        id="secao-fnrh-chave"
        title={connected ? 'Trocar a chave' : 'Conectar de novo'}
        hint="Gere a chave no sistema FNRH com o login gov.br do hotel e cole aqui."
      >
        <ConnectForm
          tenantSlug={tenantSlug}
          view={view}
          submitLabel={connected ? 'Salvar a chave nova' : 'Conectar de novo'}
        />
      </Card>

      <Card id="secao-fnrh-desconectar" title="Desconectar">
        <DisconnectForm tenantSlug={tenantSlug} />
      </Card>
    </>
  );
}

function Steps() {
  return (
    <ol className="flex list-decimal flex-col gap-1.5 pl-5 text-[0.9375rem]">
      <li>Entre no sistema FNRH com o login gov.br do hotel.</li>
      <li>Abra o módulo “Chave de Acesso API&apos;s” e gere uma chave.</li>
      <li>Copie o usuário e a chave e cole nos campos abaixo.</li>
    </ol>
  );
}

const FIELD_NAMES = ['user', 'key', 'requesterCpf', 'cnpj', 'cadastur'] as const;

function ConnectForm({
  tenantSlug,
  view,
  submitLabel,
}: {
  tenantSlug: string;
  view: FnrhPanelView;
  submitLabel: string;
}) {
  const { formProps, pending, fieldErrors, formAlert } = useActionForm(
    connectFnrhAction.bind(null, tenantSlug),
    { fields: FIELD_NAMES, resetOnSuccess: true },
  );
  return (
    <form {...formProps} aria-label="Chave de acesso da FNRH" className="flex flex-col gap-5">
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
      <div className="grid gap-5 sm:grid-cols-2">
        <TextField
          label="Usuário"
          name="user"
          autoComplete="off"
          spellCheck={false}
          error={fieldErrors.user}
        />
        <TextField
          label="Chave de acesso"
          name="key"
          type="password"
          autoComplete="new-password"
          spellCheck={false}
          error={fieldErrors.key}
        />
        <TextField
          label="CPF de quem responde pela ficha no hotel"
          name="requesterCpf"
          inputMode="numeric"
          autoComplete="off"
          placeholder="000.000.000-00"
          error={fieldErrors.requesterCpf}
          description={CPF_NOTICE}
        />
        <TextField
          label="CNPJ do hotel (opcional)"
          name="cnpj"
          inputMode="numeric"
          autoComplete="off"
          defaultValue={view.cnpj ?? ''}
          error={fieldErrors.cnpj}
        />
        <TextField
          label="Número do Cadastur (opcional)"
          name="cadastur"
          autoComplete="off"
          defaultValue={view.cadastur ?? ''}
          error={fieldErrors.cadastur}
        />
      </div>
      <Notice>{NEW_KEY_NOTICE}</Notice>
      <div>
        <SubmitButton pending={pending} pendingLabel="Testando com o governo…" className="min-h-11">
          {submitLabel}
        </SubmitButton>
      </div>
    </form>
  );
}

function TestForm({ tenantSlug }: { tenantSlug: string }) {
  const { formProps, pending, formAlert } = useActionForm(testFnrhAction.bind(null, tenantSlug));
  return (
    <form {...formProps} aria-label="Testar a conexão" className="flex flex-col gap-2">
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
      <div>
        <SubmitButton
          pending={pending}
          pendingLabel="Testando…"
          variant="outline"
          className="min-h-11"
        >
          Testar conexão
        </SubmitButton>
      </div>
    </form>
  );
}

function AutoSubmitForm({ tenantSlug, autoSubmit }: { tenantSlug: string; autoSubmit: boolean }) {
  const { formProps, pending, formAlert } = useActionForm(
    setFnrhAutoSubmitAction.bind(null, tenantSlug),
  );
  return (
    <Card id="secao-fnrh-automatico" title="Enviar sozinho no check-in">
      <form {...formProps} aria-label="Enviar sozinho no check-in" className="flex flex-col gap-3">
        {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
        <p className="flex items-start gap-2 text-[0.9375rem]">
          {autoSubmit ? (
            <CircleCheck aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-primary" />
          ) : (
            <CircleDashed
              aria-hidden="true"
              className="mt-0.5 size-5 shrink-0 text-muted-foreground"
            />
          )}
          <span>
            <strong className="font-semibold">{autoSubmit ? 'Ligado.' : 'Desligado.'}</strong>{' '}
            {autoSubmit
              ? 'A ficha vai sozinha ao governo no check-in e na saída.'
              : 'A recepção envia pelo botão “Enviar ao governo”, na ficha da reserva.'}
          </span>
        </p>
        <input type="hidden" name="autoSubmit" value={autoSubmit ? '0' : '1'} />
        <div>
          <SubmitButton
            pending={pending}
            pendingLabel="Salvando…"
            variant="outline"
            className="min-h-11"
          >
            {autoSubmit ? 'Desligar o envio automático' : 'Ligar o envio automático'}
          </SubmitButton>
        </div>
      </form>
    </Card>
  );
}

function DisconnectForm({ tenantSlug }: { tenantSlug: string }) {
  const [confirming, setConfirming] = useState(false);
  const { formProps, pending, formAlert } = useActionForm(
    disconnectFnrhAction.bind(null, tenantSlug),
    { onSuccess: () => setConfirming(false) },
  );
  if (!confirming) {
    return (
      <div className="flex flex-col gap-3">
        <p className="text-sm text-muted-foreground">
          O usuário, a chave e o CPF saem do Phzm. Os envios na fila ficam parados até conectar de
          novo.
        </p>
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
      </div>
    );
  }
  return (
    <form {...formProps} aria-label="Desconectar a FNRH" className="flex flex-col gap-3">
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
      <p className="text-sm">
        Sem a conexão, nenhuma ficha vai ao governo, e a recepção preenche a FNRH no site do
        governo. Quer mesmo desconectar?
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
