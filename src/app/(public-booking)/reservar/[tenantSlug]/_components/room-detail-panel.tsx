'use client';

import { ArrowRight, Check, CircleCheck, CircleX, UsersRound } from 'lucide-react';

import { Button } from '@/components/ui/button';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { formatBRL } from '@/lib/money';
import { MAX_PUBLIC_STAYS } from '@/modules/reservations/limits';
import type { PublicRoom, PublicRoomCategory } from '@/modules/public-hotel/public-hotel';
import type { PublicStay } from '@/modules/public-hotel/stay';

import { RateTable } from './rate-table';

export interface LocatedRoom {
  room: PublicRoom;
  category: PublicRoomCategory;
  floor: string;
  floorId: string;
  wing: string;
  note?: string;
}

export function roomStatus({ available, perNight, prices }: PublicRoom) {
  if (!available || prices.every((price) => price === null)) return 'Indisponível';
  return perNight === null ? 'Capacidade excedida' : 'Disponível';
}

export function RoomDetailPanel({
  selected,
  desktop,
  stay,
  inCart,
  cartFull,
  notice,
  next,
  onClose,
  onChoose,
  onShowCart,
  returnFocus,
}: {
  selected: LocatedRoom | undefined;
  desktop: boolean;
  stay: PublicStay;
  /** O apartamento já está no carrinho, nestas datas. */
  inCart: boolean;
  cartFull: boolean;
  /** Por que a última escolha não entrou no carrinho. */
  notice: string | undefined;
  next: (() => void) | undefined;
  onClose: () => void;
  /** Põe o apartamento no carrinho; sem carrinho na página, não há botão. */
  onChoose: (() => void) | undefined;
  onShowCart: (() => void) | undefined;
  returnFocus: () => void;
}) {
  if (!selected) {
    return (
      <aside className="hidden self-start rounded-xl border border-border/80 bg-background p-5 lg:sticky lg:top-4 lg:block">
        <h3 className="font-heading text-xl font-semibold">Detalhes do apartamento</h3>
        <p className="mt-2 text-sm text-muted-foreground">
          Selecione um quarto no mapa para ver categoria, diárias e valor da estadia.
        </p>
      </aside>
    );
  }
  const { room, category, floor, wing, note } = selected;
  const bookable = room.available && room.total !== null;
  const StatusIcon = bookable ? CircleCheck : CircleX;
  const title = `Apartamento ${room.number}`;
  const location = `${floor} · ${wing}`;
  const details = (
    <div className="grid gap-4 text-sm">
      <p className="flex items-start gap-2 font-medium">
        <StatusIcon
          aria-hidden="true"
          className={
            bookable
              ? 'mt-0.5 size-4 shrink-0 text-success'
              : 'mt-0.5 size-4 shrink-0 text-muted-foreground'
          }
        />
        <span>
          {roomStatus(room)} · {category.name}
        </span>
      </p>
      {note && <p className="rounded-lg bg-accent p-3 text-accent-foreground">{note}</p>}
      <p className="flex items-center gap-2 text-muted-foreground">
        <UsersRound aria-hidden="true" className="size-4" /> Até {category.maxGuests}{' '}
        {category.maxGuests === 1 ? 'pessoa' : 'pessoas'}
      </p>
      {category.description && <p>{category.description}</p>}
      {category.amenities.length > 0 && (
        <ul className="flex flex-wrap gap-2" aria-label="Comodidades">
          {category.amenities.map((amenity) => (
            <li
              key={amenity}
              className="rounded-md bg-secondary px-2.5 py-1.5 text-secondary-foreground"
            >
              {amenity}
            </li>
          ))}
        </ul>
      )}
      <RateTable prices={room.prices} guests={stay.children === 0 ? stay.guests : 0} />
      <div className="flex flex-wrap items-baseline justify-between gap-2 border-t border-border pt-3">
        <span className="text-muted-foreground">
          Total · {stay.nights} {stay.nights === 1 ? 'noite' : 'noites'}
        </span>
        <strong className="tabular-nums">
          {room.total === null ? '—' : formatBRL(room.total)}
        </strong>
      </div>
      {bookable ? (
        inCart ? (
          <Button
            variant="outline"
            className="h-11 motion-reduce:transition-none"
            onClick={onShowCart}
          >
            Ver sua reserva <ArrowRight aria-hidden="true" />
          </Button>
        ) : onChoose ? (
          <Button
            className="h-auto min-h-11 whitespace-normal motion-reduce:transition-none"
            disabled={cartFull}
            onClick={onChoose}
          >
            {category.guestPicksUnit ? 'Escolher apartamento' : 'Escolher este tipo de apartamento'}
          </Button>
        ) : null
      ) : (
        <Button
          variant="outline"
          className="h-auto min-h-11 whitespace-normal motion-reduce:transition-none"
          disabled={!next}
          onClick={next}
        >
          Ver próximo disponível neste andar <ArrowRight aria-hidden="true" />
        </Button>
      )}
      {bookable && !inCart && onChoose && !category.guestPicksUnit && (
        <p className="text-muted-foreground">O hotel define o número do apartamento na chegada.</p>
      )}
      <p role="status" className="text-muted-foreground empty:hidden">
        {bookable && inCart && (
          <>
            <Check aria-hidden="true" className="mr-1.5 inline size-4 align-[-0.125em]" />
            Apartamento escolhido: está na sua reserva.
          </>
        )}
        {bookable &&
          !inCart &&
          (cartFull ? `Até ${MAX_PUBLIC_STAYS} quartos por reserva.` : notice)}
        {!bookable && !next && 'Nenhum outro apartamento livre neste andar para a busca atual.'}
      </p>
    </div>
  );

  return desktop ? (
    <aside
      aria-label={title}
      className="self-start rounded-xl border border-border/80 bg-card p-5 text-card-foreground lg:sticky lg:top-4"
    >
      <div className="mb-4 border-b border-border/80 pb-3">
        <p className="mb-1 text-xs tracking-wider text-muted-foreground uppercase">{location}</p>
        <h3 className="font-heading text-2xl font-semibold tabular-nums">{title}</h3>
      </div>
      {details}
    </aside>
  ) : (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <SheetContent
        className="lg:hidden"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          returnFocus();
        }}
      >
        <SheetHeader>
          <SheetTitle aria-live="polite">{title}</SheetTitle>
          <SheetDescription>{location}</SheetDescription>
        </SheetHeader>
        <div className="px-5">{details}</div>
      </SheetContent>
    </Sheet>
  );
}
