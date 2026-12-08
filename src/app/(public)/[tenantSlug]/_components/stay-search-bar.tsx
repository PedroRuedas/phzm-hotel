'use client';

import { Search } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState, useTransition, type FormEvent } from 'react';

import { GUEST_COUNTS } from '@/brands/floor-plan';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { addDays, diffDays } from '@/lib/dates';
import { LAST_CHECK_IN, parsePublicDate, type PublicStay } from '@/modules/public-hotel/stay';

export function StaySearchBar({
  stay,
  slug,
  availableCount,
}: {
  stay: PublicStay;
  slug: string;
  availableCount: number;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const applied = {
    key: `${slug}/${stay.checkIn}/${stay.checkOut}/${stay.guests}`,
    checkIn: String(stay.checkIn),
    checkOut: String(stay.checkOut),
    guests: stay.guests,
  };
  const [draft, setDraft] = useState(applied);
  if (draft.key !== applied.key) setDraft(applied);
  const { checkIn, checkOut, guests } = draft;
  const earliestCheckIn = stay.checkIn < stay.today ? stay.checkIn : stay.today;
  const start = parsePublicDate(checkIn);
  const end = parsePublicDate(checkOut);
  const minimumCheckOut = start && start <= LAST_CHECK_IN ? addDays(start, 1) : undefined;
  const changed = checkIn !== stay.checkIn || checkOut !== stay.checkOut || guests !== stay.guests;
  const nights = start && end && end > start ? diffDays(start, end) : 0;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const query = new URLSearchParams({
      checkin: checkIn,
      checkout: checkOut,
      hospedes: String(guests),
    });
    startTransition(() => router.push(`/${slug}?${query}`, { scroll: false }));
  }

  return (
    <form
      action={`/${slug}`}
      onSubmit={submit}
      className="grid gap-4 rounded-2xl border border-border bg-card p-4 text-card-foreground shadow-xl shadow-black/5 sm:grid-cols-2 sm:p-6 lg:grid-cols-[1fr_1fr_auto_auto] lg:items-end"
    >
      <label className="grid min-w-0 gap-2 text-sm font-semibold">
        Check-in
        <Input
          type="date"
          name="checkin"
          value={checkIn}
          min={earliestCheckIn}
          max={LAST_CHECK_IN}
          required
          className="h-11 min-w-0 font-normal"
          onChange={(event) => {
            const value = event.target.value;
            const date = parsePublicDate(value);
            setDraft({
              ...draft,
              checkIn: value,
              checkOut:
                date && date <= LAST_CHECK_IN && (!end || date >= end)
                  ? addDays(date, 1)
                  : draft.checkOut,
            });
          }}
        />
      </label>
      <label className="grid min-w-0 gap-2 text-sm font-semibold">
        Check-out
        <Input
          type="date"
          name="checkout"
          value={checkOut}
          min={minimumCheckOut}
          max="9999-12-31"
          required
          className="h-11 min-w-0 font-normal"
          onChange={(event) => setDraft({ ...draft, checkOut: event.target.value })}
        />
      </label>
      <fieldset className="min-w-0">
        <legend id="public-guests" className="mb-2 text-sm font-semibold">
          Hóspedes
        </legend>
        <div
          role="radiogroup"
          aria-labelledby="public-guests"
          className="inline-flex rounded-lg border border-input p-0.5"
        >
          {GUEST_COUNTS.map((count) => (
            <label key={count} className="cursor-pointer">
              <input
                className="peer sr-only"
                type="radio"
                name="hospedes"
                value={count}
                checked={guests === count}
                onChange={() => setDraft({ ...draft, guests: count })}
                aria-label={count === 1 ? '1 hóspede' : `${count} hóspedes`}
              />
              <span className="grid h-10 min-w-11 place-items-center rounded-md px-2 text-sm font-semibold peer-checked:bg-primary peer-checked:text-primary-foreground peer-focus-visible:ring-2 peer-focus-visible:ring-ring">
                {count}
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      <Button type="submit" className="h-11" disabled={pending}>
        <Search aria-hidden="true" /> Ver disponibilidade
      </Button>
      <p aria-live="polite" className="text-sm text-muted-foreground sm:col-span-2 lg:col-span-4">
        {pending ? (
          'Consultando disponibilidade…'
        ) : (
          <>
            {nights} {nights === 1 ? 'noite' : 'noites'} · {guests}{' '}
            {guests === 1 ? 'hóspede' : 'hóspedes'}
            {changed
              ? ' · Consulte para atualizar os quartos livres.'
              : ` · ${availableCount} ${availableCount === 1 ? 'quarto livre' : 'quartos livres'}`}
          </>
        )}
      </p>
    </form>
  );
}
