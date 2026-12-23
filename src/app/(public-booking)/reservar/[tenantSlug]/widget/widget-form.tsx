'use client';

import { useState } from 'react';

import { SelectField } from '@/components/form/select-field';
import { TextField } from '@/components/form/text-field';
import { Button } from '@/components/ui/button';
import { addDays, type LocalDate } from '@/lib/dates';
import { LAST_CHECK_IN, LAST_CHECK_OUT, parsePublicDate } from '@/modules/public-hotel/stay';

import { ADULT_OPTIONS, CHILD_OPTIONS } from '../_lib/guest-options';

export function WidgetForm({ tenantSlug, today }: { tenantSlug: string; today: LocalDate }) {
  const [checkIn, setCheckIn] = useState(today);
  const [checkOut, setCheckOut] = useState<string>(() => addDays(today, 1));

  return (
    <form
      action={`/reservar/${tenantSlug}`}
      method="get"
      target="_blank"
      rel="noopener noreferrer"
      className="grid grid-cols-2 gap-3"
      aria-label="Buscar disponibilidade"
    >
      <TextField
        label="Entrada"
        name="checkIn"
        type="date"
        required
        min={today}
        max={LAST_CHECK_IN}
        value={checkIn}
        onChange={(event) => {
          const date = event.target.value as LocalDate;
          setCheckIn(date);
          if (parsePublicDate(date) && date <= LAST_CHECK_IN && checkOut <= date) {
            setCheckOut(addDays(date, 1));
          }
        }}
      />
      <TextField
        label="Saída"
        name="checkOut"
        type="date"
        required
        min={parsePublicDate(checkIn) && checkIn <= LAST_CHECK_IN ? addDays(checkIn, 1) : today}
        max={LAST_CHECK_OUT}
        value={checkOut}
        onChange={(event) => setCheckOut(event.target.value)}
      />
      <SelectField
        label="Adultos"
        name="adults"
        options={ADULT_OPTIONS.slice(0, 6)}
        defaultValue="2"
      />
      <SelectField
        label="Crianças"
        name="children"
        options={CHILD_OPTIONS.slice(0, 5)}
        defaultValue="0"
      />
      <Button type="submit" className="col-span-2 h-auto min-h-11 whitespace-normal">
        Ver disponibilidade e reservar
      </Button>
    </form>
  );
}
