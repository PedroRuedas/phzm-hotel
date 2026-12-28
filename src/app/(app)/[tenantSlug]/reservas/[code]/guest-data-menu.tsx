'use client';

import { Download, Printer, ShieldCheck, UserRoundX } from 'lucide-react';
import { useState } from 'react';

import { FormAlert } from '@/components/form/form-alert';
import { SubmitButton } from '@/components/form/submit-button';
import { TextField } from '@/components/form/text-field';
import { useActionForm } from '@/components/form/use-action-form';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import type { ReservationStatus } from '@/generated/prisma/enums';
import type { LocalDate } from '@/lib/dates';

import { STATUS, shortDate } from '../../mapa/labels';
import { anonymizeGuestsAction } from './dados/actions';

/** Reserva ainda por acontecer ou em curso: os dados ainda são necessários. */
const ACTIVE: readonly ReservationStatus[] = ['PENDING', 'CONFIRMED', 'CHECKED_IN'];

export interface RelatedReservation {
  guestId: string;
  /** `COMPANION`: acompanhante de uma reserva deste hóspede; `CONTACT`: mesmo e-mail ou telefone. */
  relation: 'COMPANION' | 'CONTACT';
  /** Nome do acompanhante (null nos de contato). */
  name: string | null;
  reservationCode: string;
  checkIn: LocalDate | null;
  status: ReservationStatus;
  /** Reservas ainda ativas deste hóspede (qualquer uma, não só a da linha). */
  activeCodes: string[];
}

/** "  ana   LIMA " e "Ana Lima" são o mesmo nome (o servidor confere de novo). */
function sameName(a: string, b: string): boolean {
  const norm = (s: string) => s.trim().replace(/\s+/g, ' ').toLocaleLowerCase('pt-BR');
  return norm(a) === norm(b);
}

/**
 * "Dados do hóspede" (LGPD) na ficha da reserva, só para quem tem `guests.export_delete`.
 * Lista os acompanhantes das reservas do hóspede e as outras reservas com o mesmo e-mail ou
 * telefone, desmarcados: quem atende marca os que entram no pedido. Exportar (JSON ou versão para imprimir) e anonimizar valem para o
 * hóspede desta reserva e os marcados. Anonimizar pede o nome digitado e é recusado se alguma
 * reserva ainda estiver ativa.
 */
export function GuestDataMenu({
  tenantSlug,
  code,
  reservationId,
  guestName,
  status,
  anonymized,
  related,
}: {
  tenantSlug: string;
  code: string;
  reservationId: string;
  guestName: string;
  status: ReservationStatus;
  anonymized: boolean;
  related: RelatedReservation[];
}) {
  const [selected, setSelected] = useState<string[]>([]);
  const [confirming, setConfirming] = useState(false);

  if (anonymized) {
    return (
      <div
        data-field="guest-data"
        className="flex items-start gap-2 rounded-lg border border-border p-3.5 text-sm"
      >
        <ShieldCheck aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-primary" />
        <p>
          Os dados pessoais deste hóspede foram anonimizados. A reserva e os valores continuam no
          histórico.
        </p>
      </div>
    );
  }

  const query = new URLSearchParams(selected.map((id) => ['guest', id])).toString();
  const base = `/${tenantSlug}/reservas/${code}/dados`;
  const suffix = query ? `?${query}` : '';
  const marked = related.filter((r) => selected.includes(r.guestId));
  const companions = related.filter((r) => r.relation === 'COMPANION');
  const contacts = related.filter((r) => r.relation === 'CONTACT');
  const blocking = [
    ...new Set([
      ...(ACTIVE.includes(status) ? [code] : []),
      ...marked.flatMap((r) => r.activeCodes),
    ]),
  ];

  function toggle(guestId: string, on: boolean) {
    setSelected((current) =>
      on ? [...new Set([...current, guestId])] : current.filter((id) => id !== guestId),
    );
  }

  return (
    <div
      data-field="guest-data"
      className="flex min-w-0 flex-col gap-4 rounded-lg border border-border p-3.5"
    >
      <div className="flex flex-col gap-1">
        <p className="text-sm font-medium">Dados do hóspede (LGPD)</p>
        <p className="text-sm text-muted-foreground">
          Quando o hóspede pedir, baixe uma cópia dos dados dele ou apague os dados pessoais.
        </p>
      </div>

      {companions.length > 0 ? (
        <RelatedList
          legend="Acompanhantes das reservas deste hóspede. Marque os que também pediram:"
          items={companions}
          selected={selected}
          onToggle={toggle}
        />
      ) : null}

      {contacts.length > 0 ? (
        <RelatedList
          legend="Outras reservas com o mesmo e-mail ou telefone. Marque só as que forem desta pessoa:"
          items={contacts}
          selected={selected}
          onToggle={toggle}
        />
      ) : null}

      <div className="flex flex-wrap gap-2">
        <Button asChild variant="outline">
          <a href={`${base}${suffix}`} download>
            <Download aria-hidden="true" />
            Baixar dados (JSON)
          </a>
        </Button>
        <Button asChild variant="outline">
          <a href={`${base}/imprimir${suffix}`} target="_blank" rel="noopener noreferrer">
            <Printer aria-hidden="true" />
            Versão para imprimir
          </a>
        </Button>
        <Button
          type="button"
          variant="outline"
          className="text-destructive"
          onClick={() => setConfirming(true)}
        >
          <UserRoundX aria-hidden="true" />
          Anonimizar dados
        </Button>
      </div>

      {confirming ? (
        <AnonymizeDialog
          tenantSlug={tenantSlug}
          reservationId={reservationId}
          guestName={guestName}
          guestIds={selected}
          markedCount={marked.length}
          blocking={blocking}
          onClose={() => setConfirming(false)}
        />
      ) : null}
    </div>
  );
}

function RelatedList({
  legend,
  items,
  selected,
  onToggle,
}: {
  legend: string;
  items: RelatedReservation[];
  selected: string[];
  onToggle: (guestId: string, on: boolean) => void;
}) {
  return (
    <fieldset className="flex flex-col gap-1">
      <legend className="mb-1 text-sm">{legend}</legend>
      {items.map((r) => {
        const tone = STATUS[r.status];
        const Icon = tone.icon;
        return (
          <label
            key={r.guestId}
            className="flex min-h-11 cursor-pointer items-center gap-3 rounded-md px-1 text-sm hover:bg-muted"
          >
            <input
              type="checkbox"
              className="size-5 shrink-0 accent-primary"
              checked={selected.includes(r.guestId)}
              onChange={(event) => onToggle(r.guestId, event.target.checked)}
            />
            <span className="flex min-w-0 flex-wrap items-center gap-x-2">
              {r.name ? <span className="font-medium break-words">{r.name}</span> : null}
              <span className={r.name ? 'tabular-nums' : 'font-medium tabular-nums'}>
                {r.reservationCode}
              </span>
              {r.checkIn ? <span>chegada {shortDate(r.checkIn)}</span> : null}
              <span className="inline-flex items-center gap-1 text-muted-foreground">
                <Icon aria-hidden="true" className="size-3.5" />
                {tone.label}
              </span>
            </span>
          </label>
        );
      })}
    </fieldset>
  );
}

function AnonymizeDialog({
  tenantSlug,
  reservationId,
  guestName,
  guestIds,
  markedCount,
  blocking,
  onClose,
}: {
  tenantSlug: string;
  reservationId: string;
  guestName: string;
  guestIds: string[];
  markedCount: number;
  /** Códigos das reservas ainda ativas entre as escolhidas. */
  blocking: string[];
  onClose: () => void;
}) {
  const [typed, setTyped] = useState('');
  const { pending, fieldErrors, formAlert, formProps } = useActionForm(
    anonymizeGuestsAction.bind(null, tenantSlug),
    { fields: ['confirmName'], onSuccess: onClose },
  );
  const matches = sameName(typed, guestName);

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Anonimizar os dados de {guestName}?</DialogTitle>
          <DialogDescription>
            Apagamos nome, telefone, e-mail, fotos e números de documento, dados opcionais,
            observações e a ficha
            {markedCount > 0
              ? ` deste hóspede e de mais ${markedCount === 1 ? '1 cadastro marcado' : `${markedCount} cadastros marcados`}`
              : ' deste hóspede'}
            . Reservas, valores e pagamentos continuam no histórico. Não dá para desfazer.
          </DialogDescription>
        </DialogHeader>
        {blocking.length > 0 ? (
          <FormAlert>
            {blocking.length === 1
              ? `A reserva ${blocking[0]} ainda está ativa.`
              : `As reservas ${blocking.join(', ')} ainda estão ativas.`}{' '}
            Só dá para anonimizar depois da saída ou do cancelamento.
          </FormAlert>
        ) : (
          <form {...formProps} className="flex flex-col gap-4">
            <input type="hidden" name="reservationId" value={reservationId} />
            {guestIds.map((id) => (
              <input key={id} type="hidden" name="guestId" value={id} />
            ))}
            {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
            <TextField
              label="Para confirmar, digite o nome do hóspede"
              name="confirmName"
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
              autoComplete="off"
              description={`Como aparece na reserva: ${guestName}`}
              error={fieldErrors.confirmName}
            />
            <div className="flex flex-col gap-2 sm:flex-row-reverse">
              <SubmitButton
                pending={pending}
                pendingLabel="Anonimizando…"
                variant="destructive"
                disabled={!matches || pending}
              >
                Anonimizar dados
              </SubmitButton>
              <Button type="button" variant="outline" onClick={onClose}>
                Cancelar
              </Button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
