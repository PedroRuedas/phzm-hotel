'use client';

import { Plus } from 'lucide-react';
import { useCallback, useMemo, useRef, useState } from 'react';

import { CheckboxField } from '@/components/form/checkbox-field';
import { FormAlert } from '@/components/form/form-alert';
import { SubmitButton } from '@/components/form/submit-button';
import { TextField } from '@/components/form/text-field';
import { TextareaField } from '@/components/form/textarea-field';
import { useActionForm } from '@/components/form/use-action-form';
import { Button } from '@/components/ui/button';
import { formatBRL } from '@/lib/money';
import type { DeskRoomType } from '@/modules/reservations/desk-form';
import { MAX_STAYS } from '@/modules/reservations/limits';

import { createReservationAction } from '../actions';
import type { NewReservationPrefill } from './_lib/prefill';
import { type StayDraft, initialDraft, nextDraft } from './_lib/stay-draft';
import { STAY_FIELDS, StayFields, type StayTotal } from './stay-fields';

const GUEST_FIELDS = ['guest.name', 'guest.phone', 'guest.email', 'notes'] as const;

/**
 * Nova reserva de balcão: hóspede e de 1 a 10 estadias, com o total ao vivo. Criar grava
 * pelo `createDeskReservation` e leva à ficha; qualquer recusa volta para o campo certo.
 */
export function NewReservationForm({
  tenantSlug,
  roomTypes,
  prefill,
  deskHoldHours,
}: {
  tenantSlug: string;
  roomTypes: readonly DeskRoomType[];
  prefill: NewReservationPrefill;
  /** Horas que a reserva aguardando sinal segura o quarto. */
  deskHoldHours: number;
}) {
  const nextKey = useRef(1);
  const [stays, setStays] = useState<StayDraft[]>(() => [initialDraft(0, roomTypes, prefill)]);
  const [totals, setTotals] = useState<Record<number, StayTotal>>({});

  const fields = useMemo(
    () => [...GUEST_FIELDS, ...stays.flatMap((_, i) => STAY_FIELDS.map((f) => `stays.${i}.${f}`))],
    [stays],
  );
  const { pending, fieldErrors, formAlert, formProps } = useActionForm(
    createReservationAction.bind(null, tenantSlug),
    { fields },
  );

  const onTotal = useCallback((key: number, total: StayTotal) => {
    setTotals((t) => (t[key] === total ? t : { ...t, [key]: total }));
  }, []);

  // Erro do servidor numa estadia mexida depois do envio já não vale: some até o próximo
  // envio (a cotação ao vivo segue avisando). `for` é a resposta em que a edição aconteceu.
  const [edited, setEdited] = useState<{ for: object; keys: number[] }>({ for: {}, keys: [] });
  const staleKeys = edited.for === fieldErrors ? edited.keys : [];
  function markEdited(keys: number[]) {
    setEdited((e) =>
      e.for === fieldErrors
        ? { for: e.for, keys: [...e.keys, ...keys] }
        : { for: fieldErrors, keys },
    );
  }

  function update(key: number, next: StayDraft) {
    setStays((all) => all.map((s) => (s.key === key ? next : s)));
    markEdited([key]);
  }

  function add() {
    const draft = nextDraft(
      nextKey.current++,
      stays.at(-1)!,
      roomTypes,
      stays.map((s) => s.roomId),
    );
    setStays((all) => [...all, draft]);
    markEdited(stays.map((s) => s.key));
  }

  function remove(key: number) {
    setStays((all) => all.filter((s) => s.key !== key));
    // As posições mudam: nenhum erro por estadia da resposta anterior continua no lugar certo.
    markEdited(stays.map((s) => s.key));
    setTotals((t) => Object.fromEntries(Object.entries(t).filter(([k]) => Number(k) !== key)));
  }

  const values = stays.map((s) => totals[s.key]);
  const grand = values.every((v): v is number => typeof v === 'number')
    ? values.reduce((sum, v) => sum + v, 0)
    : null;
  const waiting = values.some((v) => v === undefined || v === 'loading');

  return (
    <form
      {...formProps}
      aria-label="Nova reserva"
      className="grid gap-10 lg:grid-cols-[minmax(0,1fr)_18rem] lg:items-start"
    >
      <div className="flex min-w-0 flex-col gap-10">
        {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
        <section aria-labelledby="hospede" className="flex flex-col gap-5">
          <h2 id="hospede" className="text-xl font-semibold tracking-tight sm:text-2xl">
            Hóspede
          </h2>
          <TextField
            label="Nome do hóspede"
            name="guest.name"
            autoComplete="off"
            maxLength={120}
            error={fieldErrors['guest.name']}
          />
          <div className="grid gap-5 sm:grid-cols-2">
            <TextField
              label="WhatsApp (opcional)"
              name="guest.phone"
              type="tel"
              inputMode="tel"
              autoComplete="off"
              description="Com DDD, como (11) 98765-4321."
              error={fieldErrors['guest.phone']}
              className="tabular-nums"
            />
            <TextField
              label="E-mail (opcional)"
              name="guest.email"
              type="email"
              autoComplete="off"
              maxLength={254}
              error={fieldErrors['guest.email']}
            />
          </div>
          <CheckboxField
            name="whatsappOptIn"
            label="O hóspede autorizou avisos pelo WhatsApp"
            description="Só marque se ele concordou. Ele pode pedir para parar quando quiser."
          />
        </section>

        <section aria-labelledby="estadias" className="flex flex-col gap-5">
          <h2 id="estadias" className="text-xl font-semibold tracking-tight sm:text-2xl">
            {stays.length === 1 ? 'Estadia' : 'Estadias'}
          </h2>
          {stays.map((stay, index) => (
            <StayFields
              key={stay.key}
              tenantSlug={tenantSlug}
              index={index}
              draft={stay}
              roomTypes={roomTypes}
              siblings={stays.filter((s) => s.key !== stay.key)}
              fieldErrors={staleKeys.includes(stay.key) ? {} : fieldErrors}
              onChange={(next) => update(stay.key, next)}
              onRemove={stays.length > 1 ? () => remove(stay.key) : undefined}
              onTotal={onTotal}
            />
          ))}
          {stays.length < MAX_STAYS ? (
            <Button type="button" variant="outline" onClick={add} className="w-full sm:w-fit">
              <Plus aria-hidden="true" />
              Adicionar outro quarto
            </Button>
          ) : null}
        </section>

        <TextareaField
          label="Observações (opcional)"
          name="notes"
          maxLength={2000}
          description="Só a equipe vê. Ex.: chega tarde, berço no quarto."
          error={fieldErrors.notes}
        />
      </div>

      <aside className="flex flex-col gap-4 rounded-2xl bg-card px-5 py-5 lg:sticky lg:top-6">
        <div className="flex items-baseline justify-between gap-4" aria-live="polite">
          <span className="text-sm text-muted-foreground">Total</span>
          {grand === null ? (
            <span data-field="total" className="text-sm text-muted-foreground">
              {waiting ? 'Calculando...' : 'Confira as estadias'}
            </span>
          ) : (
            <span data-field="total" className="text-2xl font-semibold tabular-nums">
              {formatBRL(grand)}
            </span>
          )}
        </div>
        <p className="text-sm text-muted-foreground">
          {stays.length === 1 ? '1 quarto' : `${stays.length} quartos`}. O preço fica gravado na
          reserva; pagamentos entram depois, na ficha.
        </p>
        <CheckboxField
          name="awaitDeposit"
          label={`Aguardar sinal (segura o quarto por ${deskHoldHours === 1 ? '1 hora' : `${deskHoldHours} horas`})`}
          description="A reserva fica aguardando o sinal. Sem a confirmação no prazo, ela expira e o quarto volta para a venda."
        />
        <SubmitButton pending={pending} pendingLabel="Criando reserva..." className="w-full">
          Criar reserva
        </SubmitButton>
      </aside>
    </form>
  );
}
