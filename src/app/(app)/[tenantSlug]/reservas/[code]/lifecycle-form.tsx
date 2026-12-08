'use client';

import { TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';

import { FormAlert } from '@/components/form/form-alert';
import { SubmitButton } from '@/components/form/submit-button';
import { useActionForm } from '@/components/form/use-action-form';
import { Button } from '@/components/ui/button';
import type { LocalDate } from '@/lib/dates';
import { formatBRL } from '@/lib/money';

import { shortDate } from '../../mapa/labels';
import { checkInAction, checkOutAction, markNoShowAction } from '../actions';

export type LifecycleKind = 'checkIn' | 'checkOut' | 'noShow';

export const LIFECYCLE_TITLE: Record<LifecycleKind, string> = {
  checkIn: 'Fazer check-in',
  checkOut: 'Fazer check-out',
  noShow: 'Marcar não comparecimento',
};

const ACTION = { checkIn: checkInAction, checkOut: checkOutAction, noShow: markNoShowAction };

const SUBMIT: Record<LifecycleKind, { label: string; pending: string }> = {
  checkIn: { label: 'Confirmar check-in', pending: 'Fazendo check-in...' },
  checkOut: { label: 'Confirmar check-out', pending: 'Fazendo check-out...' },
  noShow: { label: 'Marcar não comparecimento', pending: 'Marcando...' },
};

function Note({ children }: { children: ReactNode }) {
  return (
    <p
      role="note"
      className="flex items-start gap-2 rounded-lg border border-warning bg-warning-soft px-3.5 py-3 text-sm text-foreground"
    >
      <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
      <span>{children}</span>
    </p>
  );
}

/**
 * Confirmação de check-in, check-out ou não comparecimento. Diz o que vai acontecer antes
 * de gravar: na saída antecipada, que as noites seguintes ficam livres e o valor não muda;
 * no no-show, que os quartos são liberados e o pago fica retido. O serviço confere tudo de
 * novo (data, horário de corte, status).
 */
export function LifecycleForm({
  tenantSlug,
  reservationId,
  kind,
  summary,
  early,
  today,
  paid,
  onDone,
}: {
  tenantSlug: string;
  reservationId: string;
  kind: LifecycleKind;
  summary: string;
  /** O check-out de hoje encurta a estadia. */
  early: boolean;
  today: LocalDate;
  /** Centavos já pagos (o que fica retido no no-show). */
  paid: number;
  onDone: () => void;
}) {
  const { pending, formAlert, formProps } = useActionForm(ACTION[kind].bind(null, tenantSlug), {
    onSuccess: onDone,
  });
  const submit = SUBMIT[kind];

  return (
    <form {...formProps} aria-label={LIFECYCLE_TITLE[kind]} className="flex flex-col gap-5">
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
      <input type="hidden" name="reservationId" value={reservationId} />
      <p className="text-sm">{summary}.</p>
      {kind === 'checkIn' ? (
        <p className="text-sm text-muted-foreground">
          A reserva passa para hospedada e não pode mais ser movida nem cancelada.
        </p>
      ) : null}
      {kind === 'checkOut' ? (
        early ? (
          <Note>
            Saída antecipada: as noites a partir de hoje,{' '}
            <strong className="tabular-nums">{shortDate(today)}</strong>, ficam livres para outras
            reservas. O valor da reserva não muda.
          </Note>
        ) : (
          <p className="text-sm text-muted-foreground">A reserva será encerrada.</p>
        )
      ) : null}
      {kind === 'noShow' ? (
        <Note>
          Os quartos desta reserva são liberados.{' '}
          {paid > 0 ? (
            <>
              O que já foi pago, <strong className="tabular-nums">{formatBRL(paid)}</strong>, fica
              retido, sem reembolso.
            </>
          ) : (
            'Não há pagamento a reter.'
          )}{' '}
          Isso não pode ser desfeito.
        </Note>
      ) : null}
      <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" onClick={onDone}>
          Voltar
        </Button>
        <SubmitButton
          pending={pending}
          pendingLabel={submit.pending}
          variant={kind === 'noShow' ? 'destructive' : 'default'}
        >
          {submit.label}
        </SubmitButton>
      </div>
    </form>
  );
}
