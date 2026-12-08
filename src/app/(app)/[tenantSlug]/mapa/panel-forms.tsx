'use client';

import { FileText } from 'lucide-react';
import Link from 'next/link';

import { FormAlert } from '@/components/form/form-alert';
import { SelectField } from '@/components/form/select-field';
import { SubmitButton } from '@/components/form/submit-button';
import { TextField } from '@/components/form/text-field';
import { TextareaField } from '@/components/form/textarea-field';
import { useActionForm } from '@/components/form/use-action-form';
import { Button } from '@/components/ui/button';
import { addDays, type LocalDate } from '@/lib/dates';
import type { MapRoom } from '@/modules/reservations/map-view';

import { cancelReservationAction, createBlockAction, removeBlockAction } from './actions';

const BLOCK_FIELDS = ['roomId', 'startDate', 'endDate', 'reason'] as const;

/** Bloqueio de manutenção: quarto, início e fim (noites [início, fim)) e motivo opcional. */
export function BlockForm({
  tenantSlug,
  rooms,
  preset,
  onDone,
}: {
  tenantSlug: string;
  rooms: readonly MapRoom[];
  preset: { roomId?: string; startDate: LocalDate };
  onDone: () => void;
}) {
  const { pending, fieldErrors, formAlert, formProps } = useActionForm(
    createBlockAction.bind(null, tenantSlug),
    { fields: BLOCK_FIELDS, onSuccess: onDone },
  );
  return (
    <form {...formProps} className="flex flex-col gap-5">
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
      <SelectField
        label="Quarto"
        name="roomId"
        defaultValue={preset.roomId ?? rooms[0]?.id}
        options={rooms.map((r) => ({ value: r.id, label: r.name }))}
        error={fieldErrors.roomId}
      />
      <div className="grid gap-4 sm:grid-cols-2">
        <TextField
          label="Início"
          name="startDate"
          type="date"
          defaultValue={preset.startDate}
          error={fieldErrors.startDate}
          className="tabular-nums"
        />
        <TextField
          label="Fim"
          name="endDate"
          type="date"
          defaultValue={addDays(preset.startDate, 1)}
          description="O quarto volta a vender nesta data."
          error={fieldErrors.endDate}
          className="tabular-nums"
        />
      </div>
      <TextField
        label="Motivo (opcional)"
        name="reason"
        maxLength={500}
        error={fieldErrors.reason}
      />
      <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" onClick={onDone}>
          Voltar
        </Button>
        <SubmitButton pending={pending} pendingLabel="Bloqueando...">
          Bloquear
        </SubmitButton>
      </div>
    </form>
  );
}

export function RemoveBlockForm({
  tenantSlug,
  blockId,
  onDone,
}: {
  tenantSlug: string;
  blockId: string;
  onDone: () => void;
}) {
  const { pending, formAlert, formProps } = useActionForm(
    removeBlockAction.bind(null, tenantSlug),
    { onSuccess: onDone },
  );
  return (
    <form {...formProps} className="flex flex-col gap-3">
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
      <input type="hidden" name="blockId" value={blockId} />
      <SubmitButton
        pending={pending}
        pendingLabel="Removendo..."
        variant="destructive"
        className="w-full sm:w-auto sm:self-end"
      >
        Remover bloqueio
      </SubmitButton>
    </form>
  );
}

/**
 * Cancelar pede confirmação: esta folha é o segundo passo, com motivo opcional. O mapa não
 * mostra o reembolso: se a reserva tem pagamento, o serviço recusa com o valor e a folha
 * oferece a ficha, onde o reembolso é calculado e confirmado.
 */
export function CancelForm({
  tenantSlug,
  reservationId,
  code,
  summary,
  onDone,
}: {
  tenantSlug: string;
  reservationId: string;
  /** Código da reserva, para "Abrir ficha para cancelar". */
  code: string;
  summary: string;
  onDone: () => void;
}) {
  const { pending, fieldErrors, formAlert, formProps } = useActionForm(
    cancelReservationAction.bind(null, tenantSlug),
    { fields: ['reason'], onSuccess: onDone },
  );
  const needsFolio = Boolean(fieldErrors.expectedRefund);
  return (
    <form {...formProps} aria-label="Cancelar reserva" className="flex flex-col gap-5">
      <p className="text-sm leading-relaxed text-muted-foreground">
        {summary}. O quarto volta a ficar livre nessas datas. Isso não pode ser desfeito.
      </p>
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
      <input type="hidden" name="reservationId" value={reservationId} />
      {needsFolio ? null : (
        <TextareaField
          label="Motivo (opcional)"
          name="reason"
          maxLength={500}
          error={fieldErrors.reason}
        />
      )}
      <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" onClick={onDone}>
          Manter reserva
        </Button>
        {needsFolio ? (
          <Button asChild>
            <Link href={`/${tenantSlug}/reservas/${code}`}>
              <FileText aria-hidden="true" />
              Abrir ficha para cancelar
            </Link>
          </Button>
        ) : (
          <SubmitButton pending={pending} pendingLabel="Cancelando..." variant="destructive">
            Confirmar cancelamento
          </SubmitButton>
        )}
      </div>
    </form>
  );
}
