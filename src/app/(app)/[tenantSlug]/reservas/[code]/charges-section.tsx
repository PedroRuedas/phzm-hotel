'use client';

import { Plus, Undo2 } from 'lucide-react';
import { useId, useRef, useState } from 'react';

import { FormAlert } from '@/components/form/form-alert';
import { SubmitButton } from '@/components/form/submit-button';
import { TextField } from '@/components/form/text-field';
import { TextareaField } from '@/components/form/textarea-field';
import { useActionForm } from '@/components/form/use-action-form';
import { Button } from '@/components/ui/button';
import type { ReservationStatus } from '@/generated/prisma/enums';
import { formatBRL, parseBRL } from '@/lib/money';
import type { Balance } from '@/modules/reservations/balance';
import type { FolioCharge } from '@/modules/reservations/folio';

import { nothingOwed, owedFor } from '../../mapa/labels';
import { Overlay, type Surface, surfaceForViewport } from '../../mapa/overlay';
import { dateTimeIn } from '../_lib/labels';
import { nightsLabel } from '../_lib/messages';
import { addFolioItemAction, voidFolioItemAction } from './actions';

/** Diárias de uma estadia, já somadas. */
export interface ChargeStayLine {
  id: string;
  roomName: string;
  nights: number;
  total: number;
}

type Panel = { kind: 'add' } | { kind: 'void'; item: FolioCharge };

function chargeSubtotal(quantity: string, unitPrice: string): number | null {
  const count = Number(quantity);
  if (!/^\d+$/.test(quantity.trim()) || !Number.isSafeInteger(count) || count < 1) return null;
  try {
    const subtotal = count * parseBRL(unitPrice);
    return Number.isSafeInteger(subtotal) ? subtotal : null;
  } catch {
    return null;
  }
}

function AddChargeForm({
  tenantSlug,
  reservationId,
  suggestions,
  onDone,
}: {
  tenantSlug: string;
  reservationId: string;
  suggestions: readonly string[];
  onDone: () => void;
}) {
  const listId = useId();
  const [quantity, setQuantity] = useState('1');
  const [unitPrice, setUnitPrice] = useState('');
  const subtotal = chargeSubtotal(quantity, unitPrice);
  const { pending, fieldErrors, formAlert, formProps } = useActionForm(
    addFolioItemAction.bind(null, tenantSlug),
    { fields: ['description', 'quantity', 'unitPrice'], onSuccess: onDone },
  );
  return (
    <form {...formProps} aria-label="Lançar consumo" className="flex flex-col gap-5">
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
      <input type="hidden" name="reservationId" value={reservationId} />
      <TextField
        label="Descrição"
        name="description"
        maxLength={80}
        autoComplete="off"
        list={suggestions.length > 0 ? listId : undefined}
        placeholder="Água mineral, jantar, lavanderia..."
        error={fieldErrors.description}
      />
      {suggestions.length > 0 ? (
        <datalist id={listId}>
          {suggestions.map((s) => (
            <option key={s} value={s} />
          ))}
        </datalist>
      ) : null}
      <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-4">
        <TextField
          label="Quantidade"
          name="quantity"
          inputMode="numeric"
          autoComplete="off"
          value={quantity}
          onChange={(event) => setQuantity(event.target.value)}
          error={fieldErrors.quantity}
          className="tabular-nums"
        />
        <TextField
          label="Preço unitário"
          name="unitPrice"
          value={unitPrice}
          onChange={(event) => setUnitPrice(event.target.value)}
          prefix="R$"
          inputMode="decimal"
          autoComplete="off"
          error={fieldErrors.unitPrice}
          className="tabular-nums"
        />
      </div>
      <p
        role="status"
        className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-muted px-4 py-3 text-sm"
      >
        <span>Subtotal</span>
        <span className="font-semibold tabular-nums">
          {subtotal === null ? '—' : formatBRL(subtotal)}
        </span>
      </p>
      <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" onClick={onDone}>
          Voltar
        </Button>
        <SubmitButton pending={pending} pendingLabel="Lançando...">
          Lançar na conta
        </SubmitButton>
      </div>
    </form>
  );
}

function VoidChargeForm({
  tenantSlug,
  item,
  onDone,
}: {
  tenantSlug: string;
  item: FolioCharge;
  onDone: () => void;
}) {
  const { pending, fieldErrors, formAlert, formProps } = useActionForm(
    voidFolioItemAction.bind(null, tenantSlug),
    { fields: ['reason'], onSuccess: onDone },
  );
  return (
    <form {...formProps} aria-label="Estornar consumo" className="flex flex-col gap-5">
      <p className="text-sm leading-relaxed text-muted-foreground">
        {item.description}, <span className="tabular-nums">{formatBRL(item.amount)}</span>, sai do
        saldo. O lançamento continua na conta, marcado como estornado.
      </p>
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
      <input type="hidden" name="itemId" value={item.id} />
      <TextareaField
        label="Motivo do estorno"
        name="reason"
        maxLength={200}
        required
        error={fieldErrors.reason}
      />
      <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" onClick={onDone}>
          Voltar
        </Button>
        <SubmitButton pending={pending} pendingLabel="Estornando..." variant="destructive">
          Estornar {formatBRL(item.amount)}
        </SubmitButton>
      </div>
    </form>
  );
}

/**
 * "Conta" da reserva: diárias (uma linha por estadia), consumos, pagamentos e o saldo, pela
 * regra única (total + consumos − pago). A Recepção lança consumo enquanto a reserva está
 * confirmada ou em hospedagem; quem muda reservas estorna, com motivo. Estornado aparece
 * riscado e com a palavra "estornado", nunca só pela cor.
 */
export function ChargesSection({
  tenantSlug,
  reservationId,
  stays,
  items,
  balance,
  status,
  timezone,
  suggestions,
  canCharge,
  canVoid,
}: {
  tenantSlug: string;
  reservationId: string;
  stays: readonly ChargeStayLine[];
  items: readonly FolioCharge[];
  balance: Balance;
  /** Cancelada ou expirada não deve nada: o rodapé diz o mesmo que o resumo. */
  status: ReservationStatus;
  timezone: string;
  suggestions: readonly string[];
  canCharge: boolean;
  canVoid: boolean;
}) {
  const [panel, setPanel] = useState<{ panel: Panel; surface: Surface } | null>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const voidButtons = useRef(new Map<string, HTMLButtonElement>());
  const close = () => setPanel(null);
  const returnFocus = () => {
    const button =
      panel?.panel.kind === 'void'
        ? voidButtons.current.get(panel.panel.item.id)
        : addButton.current;
    if (button?.isConnected) button.focus();
  };
  const open = (next: Panel) => setPanel({ panel: next, surface: surfaceForViewport() });

  return (
    <section aria-labelledby="conta" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="conta" className="text-xl font-semibold tracking-tight sm:text-2xl">
          Conta
        </h2>
        {canCharge ? (
          <Button
            ref={addButton}
            type="button"
            variant="outline"
            onClick={() => open({ kind: 'add' })}
          >
            <Plus aria-hidden="true" />
            Lançar consumo
          </Button>
        ) : null}
      </div>
      <table className="w-full text-sm">
        <caption className="sr-only">
          Conta da reserva: diárias, consumos, pagamentos e saldo
        </caption>
        <tbody className="tabular-nums">
          {stays.map((stay) => (
            <tr key={stay.id} className="border-b border-border">
              <th scope="row" className="py-2.5 text-left font-normal">
                Diárias do quarto {stay.roomName}
                <span className="text-muted-foreground">, {nightsLabel(stay.nights)}</span>
              </th>
              <td className="py-2.5 text-right">{formatBRL(stay.total)}</td>
              {canVoid ? <td aria-hidden="true" /> : null}
            </tr>
          ))}
          {items.map((item) => (
            <tr key={item.id} className="border-b border-border">
              <th scope="row" className="py-2.5 text-left font-normal">
                <span className={item.voided ? 'text-muted-foreground line-through' : undefined}>
                  {item.quantity > 1 ? `${item.quantity} × ` : null}
                  {item.description}
                </span>
                <span className="block text-muted-foreground">
                  {dateTimeIn(item.createdAt, timezone)}
                  {item.quantity > 1 ? `, ${formatBRL(item.unitPrice)} cada` : null}
                  {item.voided
                    ? `, estornado${item.voidReason ? `: ${item.voidReason}` : ''}`
                    : null}
                </span>
              </th>
              <td
                className={`py-2.5 text-right align-top ${item.voided ? 'text-muted-foreground line-through' : ''}`}
              >
                {formatBRL(item.amount)}
              </td>
              {canVoid ? (
                <td className="w-0 py-1 pl-2 text-right align-top">
                  {item.voided ? null : (
                    <Button
                      ref={(el) => {
                        if (el) voidButtons.current.set(item.id, el);
                        else voidButtons.current.delete(item.id);
                      }}
                      type="button"
                      variant="ghost"
                      aria-label={`Estornar ${item.description}`}
                      onClick={() => open({ kind: 'void', item })}
                    >
                      <Undo2 aria-hidden="true" />
                      Estornar
                    </Button>
                  )}
                </td>
              ) : null}
            </tr>
          ))}
          <tr className="border-b border-border">
            <th scope="row" className="py-2.5 text-left font-normal">
              Pagamentos recebidos
            </th>
            <td className="py-2.5 text-right">{formatBRL(-balance.paid)}</td>
            {canVoid ? <td aria-hidden="true" /> : null}
          </tr>
        </tbody>
        <tfoot>
          <tr className="font-semibold">
            <th scope="row" className="pt-2.5 text-left">
              {balance.balance < 0 ? 'Crédito do hóspede' : 'Saldo'}
            </th>
            <td data-field="account-balance" className="pt-2.5 text-right tabular-nums">
              {balance.balance < 0
                ? formatBRL(-balance.balance)
                : nothingOwed(status)
                  ? 'Sem saldo a receber'
                  : formatBRL(owedFor(status, balance.balance))}
            </td>
            {canVoid ? <td aria-hidden="true" /> : null}
          </tr>
        </tfoot>
      </table>
      {items.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {canCharge
            ? 'Nenhum consumo ainda. Frigobar, refeições e serviços lançados aqui entram no saldo na hora.'
            : 'Nenhum consumo lançado nesta reserva.'}
        </p>
      ) : null}
      {panel?.panel.kind === 'add' ? (
        <Overlay
          surface={panel.surface}
          title="Lançar consumo"
          description="Entra na conta e no saldo do hóspede."
          onClose={close}
          returnFocus={returnFocus}
        >
          <AddChargeForm
            tenantSlug={tenantSlug}
            reservationId={reservationId}
            suggestions={suggestions}
            onDone={close}
          />
        </Overlay>
      ) : null}
      {panel?.panel.kind === 'void' ? (
        <Overlay
          surface={panel.surface}
          title="Estornar consumo"
          onClose={close}
          returnFocus={returnFocus}
        >
          <VoidChargeForm tenantSlug={tenantSlug} item={panel.panel.item} onDone={close} />
        </Overlay>
      ) : null}
    </section>
  );
}
