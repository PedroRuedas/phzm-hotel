'use client';

import { TriangleAlert } from 'lucide-react';
import { type ReactNode, useState } from 'react';

import { FormAlert } from '@/components/form/form-alert';
import { SelectField } from '@/components/form/select-field';
import { SubmitButton } from '@/components/form/submit-button';
import { TextareaField } from '@/components/form/textarea-field';
import { useActionForm } from '@/components/form/use-action-form';
import { Button } from '@/components/ui/button';
import type { LocalDate } from '@/lib/dates';
import { formatBRL } from '@/lib/money';

import { shortDate } from '../../mapa/labels';
import { FNRH_CHECKIN_WARNING } from '../_lib/messages';
import { checkInAction, checkOutAction, markNoShowAction } from '../actions';

export type LifecycleKind = 'checkIn' | 'checkOut' | 'noShow';

export const LIFECYCLE_TITLE: Record<LifecycleKind, string> = {
  checkIn: 'Fazer check-in',
  checkOut: 'Fazer check-out',
  noShow: 'Marcar não comparecimento',
};

const FIELDS = ['pendingReason'] as const;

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

export interface CheckOutMoney {
  /** Saldo pela regra única (centavos); negativo é crédito do hóspede. */
  balance: number;
  /** Na saída antecipada, quanto somam as noites não usadas (sai do valor se não cobrar). */
  unusedNights: number;
  /** Pode liberar a saída com saldo a receber como pendência (gerente ou dono). */
  canReleasePending: boolean;
}

const CHARGE_OPTIONS = [
  { value: 'sim', label: 'Sim, cobrar' },
  { value: 'nao', label: 'Não cobrar' },
] as const;

/** O dinheiro da saída: saldo, a escolha das noites não usadas e a pendência do gerente. */
function CheckOutMoneyFields({
  money,
  early,
  today,
  error,
}: {
  money: CheckOutMoney;
  early: boolean;
  today: LocalDate;
  error?: string;
}) {
  const [charge, setCharge] = useState<'sim' | 'nao'>('sim');
  const askCharge = early && money.unusedNights > 0;
  const removed = askCharge && charge === 'nao' ? money.unusedNights : 0;
  const balance = money.balance - removed;

  return (
    <>
      {early ? (
        <Note>
          Saída antecipada: as noites a partir de hoje,{' '}
          <strong className="tabular-nums">{shortDate(today)}</strong>, ficam livres para outras
          reservas.
          {askCharge ? null : ' O valor da reserva não muda.'}
        </Note>
      ) : (
        <p className="text-sm text-muted-foreground">
          A reserva será encerrada e os quartos vão para a limpeza.
        </p>
      )}

      {askCharge ? (
        <SelectField
          label="Cobrar as noites não usadas?"
          name="chargeUnusedNights"
          value={charge}
          onChange={(event) => setCharge(event.currentTarget.value as 'sim' | 'nao')}
          options={CHARGE_OPTIONS}
          description={
            charge === 'nao'
              ? `${formatBRL(money.unusedNights)} saem do valor da reserva.`
              : `As noites não usadas somam ${formatBRL(money.unusedNights)} e continuam no valor.`
          }
        />
      ) : null}

      <dl aria-live="polite" className="flex flex-col gap-0.5 rounded-xl bg-muted/60 px-4 py-3">
        <dt className="text-sm text-muted-foreground">
          {balance < 0 ? 'Crédito do hóspede' : 'Saldo a receber'}
        </dt>
        <dd data-field="checkout-balance" className="text-lg font-semibold tabular-nums">
          {formatBRL(Math.abs(balance))}
        </dd>
      </dl>

      {balance < 0 ? (
        <Note>
          Hóspede tem <strong className="tabular-nums">{formatBRL(-balance)}</strong> a receber de
          volta.
        </Note>
      ) : null}

      {balance > 0 && money.canReleasePending ? (
        <>
          <Note>
            Falta receber <strong className="tabular-nums">{formatBRL(balance)}</strong>. Registre o
            pagamento antes ou libere a saída como pendência: o valor fica na lista &ldquo;Com
            pendência&rdquo; até ser pago.
          </Note>
          <TextareaField
            label="Motivo da pendência"
            name="pendingReason"
            required
            minLength={3}
            maxLength={200}
            placeholder="Ex.: a empresa paga na sexta"
            error={error}
          />
        </>
      ) : null}

      {balance > 0 && !money.canReleasePending ? (
        <Note>
          Falta receber <strong className="tabular-nums">{formatBRL(balance)}</strong>. Registre o
          pagamento ou peça ao gerente para liberar como pendência.
        </Note>
      ) : null}
    </>
  );
}

/** O check-out vai ser recusado (saldo a receber e quem confirma não libera pendência). */
function blockedByBalance(money: CheckOutMoney, early: boolean): boolean {
  if (money.canReleasePending) return false;
  // Sem cobrar as noites não usadas o saldo pode zerar: aí a escolha decide, e o serviço confere.
  const lowest = early ? money.balance - money.unusedNights : money.balance;
  return lowest > 0;
}

/**
 * Confirmação de check-in, check-out ou não comparecimento. Diz o que vai acontecer antes
 * de gravar: no check-out, o saldo (saída só com a conta zerada, ou com pendência liberada
 * pelo gerente) e, na saída antecipada, se as noites não usadas são cobradas; no no-show, que
 * os quartos são liberados e o pago fica retido. O serviço confere tudo de novo (data,
 * horário de corte, status, saldo).
 */
export function LifecycleForm({
  tenantSlug,
  reservationId,
  kind,
  summary,
  early,
  today,
  paid,
  fnrhBlocked = false,
  money,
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
  /** Algum hóspede a enviar sem ficha pronta para a FNRH: o check-in avisa, mas não bloqueia. */
  fnrhBlocked?: boolean;
  money: CheckOutMoney;
  onDone: () => void;
}) {
  const { pending, fieldErrors, formAlert, formProps } = useActionForm(
    ACTION[kind].bind(null, tenantSlug),
    { onSuccess: onDone, fields: FIELDS },
  );
  const submit = SUBMIT[kind];
  const blocked = kind === 'checkOut' && blockedByBalance(money, early);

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

      {kind === 'checkIn' && fnrhBlocked ? (
        <Note>
          {FNRH_CHECKIN_WARNING}. Dá para fazer o check-in agora e completar a ficha depois, em
          Hóspedes da reserva.
        </Note>
      ) : null}

      {kind === 'checkOut' ? (
        <CheckOutMoneyFields
          money={money}
          early={early}
          today={today}
          error={fieldErrors.pendingReason}
        />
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
          disabled={pending || blocked}
        >
          {submit.label}
        </SubmitButton>
      </div>
    </form>
  );
}
