'use client';

import { LoaderCircle, Trash2 } from 'lucide-react';
import { useEffect, useId, useRef } from 'react';

import { SelectField } from '@/components/form/select-field';
import { TextField } from '@/components/form/text-field';
import { Button } from '@/components/ui/button';
import { formatBRL } from '@/lib/money';
import type { DeskRoomType } from '@/modules/reservations/desk-form';

import { dayLabel } from '../../mapa/labels';
import {
  DATES_ORDER,
  ROOM_TAKEN,
  SAME_RESERVATION,
  TYPE_FULL,
  capacityMessage,
  minStayMessage,
  nightsLabel,
} from '../_lib/messages';
import {
  type StayDraft,
  type StayRange,
  clashes,
  isDate,
  withCheckIn,
  withType,
} from './_lib/stay-draft';
import { useStayCheck } from './use-stay-check';

/** Centavos; 'loading' enquanto cota; null sem cotação válida (datas, quarto ocupado, mínimo). */
export type StayTotal = number | 'loading' | null;

export const STAY_FIELDS = [
  'roomTypeId',
  'roomId',
  'ratePlanId',
  'checkIn',
  'checkOut',
  'adults',
  'children',
] as const;

function range(from: number, to: number): number[] {
  return Array.from({ length: Math.max(to - from + 1, 0) }, (_, i) => from + i);
}

/**
 * Uma estadia da nova reserva: tipo → quarto (os ocupados nas datas aparecem marcados) → datas → adultos/crianças → plano (só os ativos do tipo), com o preço
 * ao vivo noite a noite. Erros do servidor têm precedência sobre os da cotação no campo.
 */
export function StayFields({
  tenantSlug,
  index,
  draft,
  roomTypes,
  siblings,
  fieldErrors,
  onChange,
  onRemove,
  onTotal,
}: {
  tenantSlug: string;
  index: number;
  draft: StayDraft;
  roomTypes: readonly DeskRoomType[];
  /** As outras estadias desta reserva (o mesmo quarto nas mesmas noites é recusado). */
  siblings: readonly StayRange[];
  fieldErrors: Record<string, string>;
  onChange: (next: StayDraft) => void;
  onRemove?: () => void;
  onTotal: (key: number, total: StayTotal) => void;
}) {
  const type = roomTypes.find((t) => t.id === draft.roomTypeId) ?? roomTypes[0]!;
  const state = useStayCheck(tenantSlug, draft);
  const check = state.status === 'done' ? state.check : null;
  const quote = check?.quote ?? null;
  const headingId = useId();
  const name = (field: string) => `stays.${index}.${field}`;
  const err = (field: string) => fieldErrors[name(field)];

  const clash = clashes(draft, siblings);
  const blocked =
    clash || Boolean(check && (check.roomAvailable === false || quote?.minStayViolated));
  const total: StayTotal =
    state.status === 'loading' ? 'loading' : quote && !blocked ? quote.total : null;
  const report = useRef(onTotal);
  useEffect(() => {
    report.current = onTotal;
  });
  useEffect(() => {
    report.current(draft.key, total);
  }, [draft.key, total]);

  // Quarto escolhido pela tela e ocupado: troca sozinho pelo primeiro livre do tipo.
  const change = useRef(onChange);
  useEffect(() => {
    change.current = onChange;
  });
  const firstFree = check?.freeRoomIds[0];
  useEffect(() => {
    if (draft.autoRoom && check?.roomAvailable === false && firstFree) {
      change.current({ ...draft, roomId: firstFree });
    }
  }, [draft, check?.roomAvailable, firstFree]);

  const datesOk =
    !isDate(draft.checkIn) || !isDate(draft.checkOut) || draft.checkOut > draft.checkIn;
  // Escolha da tela e nenhum livre para trocar: o tipo está lotado nessas datas.
  const typeFull = Boolean(
    check && check.roomAvailable === false && draft.autoRoom && check.freeRoomIds.length === 0,
  );
  const roomError =
    err('roomId') ??
    (clash
      ? SAME_RESERVATION
      : typeFull
        ? TYPE_FULL
        : check?.roomAvailable === false && !draft.autoRoom
          ? ROOM_TAKEN
          : undefined);
  const checkOutError =
    err('checkOut') ??
    (!datesOk ? DATES_ORDER : quote?.minStayViolated ? minStayMessage(quote.minStay) : undefined);
  const adultsError =
    err('adults') ?? (check?.overCapacity ? capacityMessage(check.maxOccupancy) : undefined);

  return (
    <div
      role="group"
      aria-labelledby={headingId}
      className="flex min-w-0 flex-col gap-5 rounded-2xl bg-card px-4 py-5 sm:px-6"
    >
      <div className="flex min-h-11 items-center justify-between gap-3">
        <h3 id={headingId} className="text-lg font-semibold tracking-tight">
          Estadia {index + 1}
        </h3>
        {onRemove ? (
          <Button type="button" variant="ghost" onClick={onRemove} className="-mr-2">
            <Trash2 aria-hidden="true" />
            Remover
            <span className="sr-only">estadia {index + 1}</span>
          </Button>
        ) : null}
      </div>
      <div className="grid gap-5 sm:grid-cols-2">
        <SelectField
          label="Tipo de quarto"
          name={name('roomTypeId')}
          value={draft.roomTypeId}
          onChange={(e) => {
            const next = roomTypes.find((t) => t.id === e.target.value);
            if (next)
              onChange(
                withType(
                  draft,
                  next,
                  siblings.map((o) => o.roomId),
                ),
              );
          }}
          options={roomTypes.map((t) => ({ value: t.id, label: t.name }))}
          error={err('roomTypeId')}
        />
        <SelectField
          label="Quarto"
          name={name('roomId')}
          value={draft.roomId}
          onChange={(e) => onChange({ ...draft, roomId: e.target.value, autoRoom: false })}
          options={type.rooms.map((r) => {
            const busy = check !== null && !check.freeRoomIds.includes(r.id);
            return { value: r.id, label: busy ? `${r.name} (ocupado)` : r.name };
          })}
          error={roomError}
        />
        <TextField
          label="Entrada"
          name={name('checkIn')}
          type="date"
          value={draft.checkIn}
          onChange={(e) => onChange(withCheckIn(draft, e.target.value))}
          error={err('checkIn')}
          className="tabular-nums"
        />
        <TextField
          label="Saída"
          name={name('checkOut')}
          type="date"
          value={draft.checkOut}
          onChange={(e) => onChange({ ...draft, checkOut: e.target.value })}
          error={checkOutError}
          className="tabular-nums"
        />
        <div className="grid grid-cols-2 gap-4">
          <SelectField
            label="Adultos"
            name={name('adults')}
            value={String(draft.adults)}
            onChange={(e) => onChange({ ...draft, adults: Number(e.target.value) })}
            options={range(1, Math.max(type.maxOccupancy, draft.adults)).map((n) => ({
              value: String(n),
              label: String(n),
            }))}
            error={adultsError}
            className="tabular-nums"
          />
          <SelectField
            label="Crianças"
            name={name('children')}
            value={String(draft.children)}
            onChange={(e) => onChange({ ...draft, children: Number(e.target.value) })}
            options={range(0, Math.max(type.maxOccupancy, draft.children)).map((n) => ({
              value: String(n),
              label: String(n),
            }))}
            error={err('children')}
            className="tabular-nums"
          />
        </div>
        <SelectField
          label="Plano de tarifa"
          name={name('ratePlanId')}
          value={draft.ratePlanId}
          onChange={(e) => onChange({ ...draft, ratePlanId: e.target.value })}
          options={type.plans.map((p) => ({ value: p.id, label: p.name }))}
          error={err('ratePlanId')}
        />
      </div>
      <StayPrice state={state} blocked={blocked} />
    </div>
  );
}

/** Estadia recusada (quarto ocupado, mesmo quarto em outra estadia, mínimo): sem preço. */
function StayPrice({
  state,
  blocked,
}: {
  state: ReturnType<typeof useStayCheck>;
  blocked: boolean;
}) {
  const quote = state.status === 'done' && !blocked ? state.check.quote : null;
  return (
    <div aria-live="polite" className="border-t border-border pt-4 text-sm">
      {state.status === 'loading' ? (
        <p className="inline-flex items-center gap-2 text-muted-foreground">
          <LoaderCircle
            aria-hidden="true"
            className="size-4 animate-spin motion-reduce:animate-none"
          />
          Calculando o preço...
        </p>
      ) : state.status === 'error' ? (
        <p className="text-destructive">{state.message}</p>
      ) : quote ? (
        <details className="group">
          <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-4 rounded-lg">
            <span>
              {nightsLabel(quote.nights.length)}{' '}
              <span className="text-muted-foreground underline underline-offset-4 group-open:no-underline">
                (ver noite a noite)
              </span>
            </span>
            <span className="text-base font-semibold tabular-nums">{formatBRL(quote.total)}</span>
          </summary>
          <ul className="mt-2 flex flex-col gap-1 tabular-nums">
            {quote.nights.map((n) => (
              <li key={n.date} className="flex justify-between gap-4">
                <span>{dayLabel(n.date)}</span>
                <span>{formatBRL(n.total)}</span>
              </li>
            ))}
          </ul>
        </details>
      ) : (
        <p className="text-muted-foreground">
          {state.status === 'idle'
            ? 'Escolha as datas para ver o preço.'
            : 'Confira os campos acima para ver o preço.'}
        </p>
      )}
    </div>
  );
}
