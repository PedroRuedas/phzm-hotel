'use client';

import { CircleAlert, LoaderCircle } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, useTransition } from 'react';
import { toast } from 'sonner';

import { FormAlert } from '@/components/form/form-alert';
import { SelectField } from '@/components/form/select-field';
import { TextField } from '@/components/form/text-field';
import { Button } from '@/components/ui/button';
import { parseLocalDate, type LocalDate } from '@/lib/dates';
import { formatBRL } from '@/lib/money';
import type { MovePreview } from '@/modules/reservations/change';
import type { MapBar, MapRoom } from '@/modules/reservations/map-view';

import type { Guarded } from '../_lib/member-action';
import { moveStayAction, previewMoveAction } from './actions';
import type { StayRange } from './_lib/drag-math';
import { shortDate } from './labels';

const ROOM_TAKEN = 'Esse quarto já está ocupado nessas datas.';
const STARTED = 'Esta reserva já começou ou foi encerrada e não pode ser movida por aqui.';
const CHANGEABLE = ['PENDING', 'CONFIRMED'];
const PREVIEW_FAILED = 'Não foi possível calcular a prévia agora. Tente de novo.';

interface Values {
  roomId: string;
  checkIn: string;
  checkOut: string;
}

const keyOf = (v: Values) => `${v.roomId}|${v.checkIn}|${v.checkOut}`;

function toForm(stayId: string, v: Values): FormData {
  const form = new FormData();
  form.set('stayId', stayId);
  form.set('roomId', v.roomId);
  form.set('checkIn', v.checkIn);
  form.set('checkOut', v.checkOut);
  return form;
}

function signed(cents: number): string {
  return cents > 0 ? `+${formatBRL(cents)}` : formatBRL(cents);
}

function isDate(s: string): s is LocalDate {
  try {
    parseLocalDate(s);
    return true;
  } catch {
    return false;
  }
}

/**
 * Mover/estender com prévia: quarto e datas editáveis (o arrastar só preenche), preço
 * antigo, novo e diferença do `previewMove`, e "Confirmar mudança" só com o quarto livre.
 * Qualquer recusa ao gravar aparece aqui dentro (não num aviso fora do diálogo) e o mapa
 * recarrega para mostrar o estado real.
 */
export function MoveForm({
  tenantSlug,
  bar,
  initial,
  rooms,
  onDone,
  onTargetChange,
}: {
  tenantSlug: string;
  bar: MapBar & { reservation: NonNullable<MapBar['reservation']> };
  initial: StayRange;
  rooms: readonly MapRoom[];
  onDone: () => void;
  /** Avisa a grade do destino atual, para o contorno da prévia acompanhar os campos. */
  onTargetChange?: (target: StayRange | null) => void;
}) {
  const router = useRouter();
  const [values, setValues] = useState<Values>(initial);
  const [result, setResult] = useState<{ key: string; value: Guarded<MovePreview> } | null>(null);
  const [saveError, setSaveError] = useState<{ key: string; message: string } | null>(null);
  const [saving, startSaving] = useTransition();
  const latest = useRef('');
  const key = keyOf(values);
  const stayId = bar.reservation.stayId;
  const unchanged =
    values.roomId === bar.roomId &&
    values.checkIn === bar.startDate &&
    values.checkOut === bar.endDate;

  const onTarget = useRef(onTargetChange);
  useEffect(() => {
    onTarget.current = onTargetChange;
  });

  useEffect(() => {
    latest.current = key;
    const { roomId, checkIn, checkOut } = values;
    onTarget.current?.(
      isDate(checkIn) && isDate(checkOut) && !unchanged ? { roomId, checkIn, checkOut } : null,
    );
    // Falha de rede/servidor vira erro na tela: o diálogo nunca fica preso em "…".
    void previewMoveAction(tenantSlug, null, toForm(stayId, values))
      .catch((): Guarded<MovePreview> => ({ ok: false, at: Date.now(), error: PREVIEW_FAILED }))
      .then((value) => {
        if (latest.current === key) setResult({ key, value });
      });
  }, [key, values, unchanged, stayId, tenantSlug]);

  const preview = result?.key === key ? result.value : null;
  const loading = preview === null;
  const fieldErrors = preview && !preview.ok ? (preview.fieldErrors ?? {}) : {};
  const previewError =
    preview && !preview.ok && Object.keys(fieldErrors).length === 0 ? preview.error : undefined;
  const data = preview?.ok ? preview.value : null;
  const blocked = data && !data.available;
  const changeable = CHANGEABLE.includes(bar.reservation.status);
  const error = saveError?.key === key ? saveError.message : undefined;

  function set(name: keyof Values) {
    return (event: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
      setValues((v) => ({ ...v, [name]: event.target.value }));
  }

  function confirm() {
    startSaving(async () => {
      const r = await moveStayAction(tenantSlug, null, toForm(stayId, values));
      if (r.ok) {
        toast.success(r.message);
        onDone();
        return;
      }
      setSaveError({ key, message: r.error });
      // O mapa pode estar velho (alguém ocupou o quarto): recarrega o estado real.
      router.refresh();
    });
  }

  return (
    <div className="flex flex-col gap-5">
      <p className="text-sm text-muted-foreground">
        {bar.reservation.guestName}, reserva{' '}
        <span className="font-medium text-foreground">{bar.reservation.code}</span>. Datas atuais:{' '}
        <span className="tabular-nums">
          {shortDate(bar.startDate)} a {shortDate(bar.endDate)}
        </span>
        .
      </p>

      <div className="grid gap-4 sm:grid-cols-2">
        <div className="sm:col-span-2">
          <SelectField
            label="Quarto"
            name="roomId"
            value={values.roomId}
            onChange={set('roomId')}
            options={rooms.map((r) => ({ value: r.id, label: r.name }))}
            error={fieldErrors.roomId}
          />
        </div>
        <TextField
          label="Entrada"
          name="checkIn"
          type="date"
          value={values.checkIn}
          onChange={set('checkIn')}
          error={fieldErrors.checkIn}
          className="tabular-nums"
        />
        <TextField
          label="Saída"
          name="checkOut"
          type="date"
          value={values.checkOut}
          onChange={set('checkOut')}
          error={fieldErrors.checkOut}
          className="tabular-nums"
        />
      </div>

      <dl
        aria-live="polite"
        aria-busy={loading}
        className="grid grid-cols-3 gap-3 rounded-2xl bg-secondary/60 px-4 py-3 text-sm"
      >
        <div className="flex flex-col gap-0.5">
          <dt className="text-muted-foreground">Antes</dt>
          <dd className="font-medium tabular-nums">{data ? formatBRL(data.oldTotal) : '...'}</dd>
        </div>
        <div className="flex flex-col gap-0.5">
          <dt className="text-muted-foreground">Depois</dt>
          <dd className="font-medium tabular-nums">{data ? formatBRL(data.newTotal) : '...'}</dd>
        </div>
        <div className="flex flex-col gap-0.5">
          <dt className="text-muted-foreground">Diferença</dt>
          <dd className="font-semibold tabular-nums">{data ? signed(data.diff) : '...'}</dd>
        </div>
      </dl>

      {blocked ? (
        <p role="alert" className="flex items-start gap-2 text-sm font-medium text-destructive">
          <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          {changeable ? ROOM_TAKEN : STARTED}
        </p>
      ) : null}
      {previewError ? <FormAlert>{previewError}</FormAlert> : null}
      {error ? <FormAlert>{error}</FormAlert> : null}
      {unchanged && data ? (
        <p className="text-sm text-muted-foreground">
          Escolha outro quarto ou outras datas para mover.
        </p>
      ) : null}

      <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" onClick={onDone}>
          Voltar
        </Button>
        <Button
          type="button"
          onClick={confirm}
          disabled={!data || !data.available || unchanged || saving || Boolean(error)}
        >
          {saving ? (
            <>
              <LoaderCircle
                aria-hidden="true"
                className="animate-spin motion-reduce:animate-none"
              />
              Salvando...
            </>
          ) : (
            'Confirmar mudança'
          )}
        </Button>
      </div>
    </div>
  );
}
