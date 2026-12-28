'use client';

import { useId, useRef, useState } from 'react';

import { FormAlert } from '@/components/form/form-alert';
import { SelectField } from '@/components/form/select-field';
import { SubmitButton } from '@/components/form/submit-button';
import { TextField } from '@/components/form/text-field';
import { useActionForm } from '@/components/form/use-action-form';
import { Button } from '@/components/ui/button';

import {
  addIcalFeedAction,
  removeIcalFeedAction,
  rotateExportTokenAction,
  syncFeedNowAction,
} from './actions';

const CHANNEL_OPTIONS = [
  { value: 'BOOKING', label: 'Booking' },
  { value: 'AIRBNB', label: 'Airbnb' },
  { value: 'OTHER', label: 'Outro canal' },
] as const;

/** Cola o link iCal que o canal fornece (Booking: extranet; Airbnb: Calendário). */
export function AddFeedForm({ tenantSlug, roomId }: { tenantSlug: string; roomId: string }) {
  const { pending, fieldErrors, formAlert, formProps } = useActionForm(
    addIcalFeedAction.bind(null, tenantSlug),
    { resetOnSuccess: true, fields: ['channel', 'url'] },
  );
  return (
    <form {...formProps} aria-label="Adicionar calendário externo" className="flex flex-col gap-4">
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
      <input type="hidden" name="roomId" value={roomId} />
      <div className="grid gap-4 sm:grid-cols-[12rem_minmax(0,1fr)]">
        <SelectField
          label="Canal"
          name="channel"
          options={CHANNEL_OPTIONS}
          defaultValue="BOOKING"
          error={fieldErrors.channel}
        />
        <TextField
          label="Link do calendário (iCal)"
          name="url"
          type="url"
          inputMode="url"
          autoComplete="off"
          placeholder="https://"
          error={fieldErrors.url}
          description="O link termina em .ics. Ele dá acesso ao calendário: não compartilhe."
        />
      </div>
      <SubmitButton pending={pending} pendingLabel="Adicionando…" className="w-full sm:w-fit">
        Adicionar calendário
      </SubmitButton>
    </form>
  );
}

export function SyncFeedForm({
  tenantSlug,
  roomId,
  feedId,
  label,
}: {
  tenantSlug: string;
  roomId: string;
  feedId: string;
  label: string;
}) {
  const { pending, formAlert, formProps } = useActionForm(syncFeedNowAction.bind(null, tenantSlug));
  return (
    <form {...formProps} aria-label={`Sincronizar ${label}`} className="flex flex-col gap-2">
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
      <input type="hidden" name="roomId" value={roomId} />
      <input type="hidden" name="feedId" value={feedId} />
      <SubmitButton pending={pending} pendingLabel="Sincronizando…" className="w-full sm:w-fit">
        Sincronizar agora
      </SubmitButton>
    </form>
  );
}

export function RemoveFeedForm({
  tenantSlug,
  roomId,
  feedId,
  label,
}: {
  tenantSlug: string;
  roomId: string;
  feedId: string;
  label: string;
}) {
  const [confirming, setConfirming] = useState(false);
  const confirmationId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const { pending, formAlert, formProps } = useActionForm(
    removeIcalFeedAction.bind(null, tenantSlug),
    { onSuccess: () => setConfirming(false) },
  );
  return (
    <form {...formProps} aria-label={`Remover ${label}`} className="flex flex-col gap-2">
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
      <input type="hidden" name="roomId" value={roomId} />
      <input type="hidden" name="feedId" value={feedId} />
      <Button
        ref={trigger}
        type="button"
        variant="outline"
        aria-expanded={confirming}
        aria-controls={confirmationId}
        aria-label={`Remover ${label}`}
        disabled={pending}
        className="w-full sm:w-fit"
        onClick={() => setConfirming(!confirming)}
      >
        Remover
      </Button>
      <div id={confirmationId} hidden={!confirming}>
        {confirming ? (
          <div className="flex flex-col gap-3">
            <p id={`${confirmationId}-impact`} className="text-sm">
              Remover {label} interrompe a importação e libera as noites bloqueadas por esse
              calendário.
            </p>
            <div className="flex flex-wrap gap-2">
              <SubmitButton
                pending={pending}
                pendingLabel="Removendo…"
                variant="destructive"
                aria-describedby={`${confirmationId}-impact`}
              >
                Confirmar remoção
              </SubmitButton>
              <Button
                type="button"
                variant="ghost"
                disabled={pending}
                onClick={() => {
                  setConfirming(false);
                  trigger.current?.focus();
                }}
              >
                Cancelar
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    </form>
  );
}

/** Link de exportação de um canal: "Copiar" e, para quem gerencia, "Gerar novo link". */
export function ExportLink({
  tenantSlug,
  roomId,
  channel,
  target,
  url,
  canManage,
}: {
  tenantSlug: string;
  roomId: string;
  channel: string;
  target: string;
  url: string;
  canManage: boolean;
}) {
  const [feedback, setFeedback] = useState<string | null>(null);
  const { pending, formAlert, formProps } = useActionForm(
    rotateExportTokenAction.bind(null, tenantSlug),
    { onSuccess: () => setFeedback(null) },
  );

  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      setFeedback('Link copiado.');
    } catch {
      setFeedback('Não conseguimos copiar. Selecione o link e copie manualmente.');
    }
  }

  const id = `exportar-${channel.toLowerCase()}`;
  return (
    <div className="flex min-w-0 flex-col gap-3 rounded-xl border border-border p-4">
      <h3 id={id} className="font-sans text-base font-semibold">
        Link {target}
      </h3>
      <p
        aria-labelledby={id}
        data-export-url
        className="break-all rounded-md bg-muted px-3 py-2 font-mono text-sm select-all"
      >
        {url}
      </p>
      <div className="flex flex-wrap items-start gap-2">
        <Button type="button" variant="outline" className="min-h-11" onClick={copy}>
          Copiar link {target}
        </Button>
        {canManage ? (
          <form
            {...formProps}
            aria-label={`Gerar novo link ${target}`}
            onSubmit={(event) => {
              if (
                !window.confirm(
                  'Gerar um link novo? O link atual para de funcionar na hora, e o canal precisa receber o novo.',
                )
              ) {
                event.preventDefault();
                return;
              }
              formProps.onSubmit(event);
            }}
          >
            <input type="hidden" name="roomId" value={roomId} />
            <input type="hidden" name="channel" value={channel} />
            <SubmitButton pending={pending} pendingLabel="Gerando…" variant="ghost">
              Gerar novo link
            </SubmitButton>
          </form>
        ) : null}
      </div>
      <p role="status" aria-live="polite" className="text-sm text-muted-foreground empty:hidden">
        {feedback}
      </p>
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
    </div>
  );
}
