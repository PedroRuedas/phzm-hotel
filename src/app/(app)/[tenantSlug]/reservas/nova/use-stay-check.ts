'use client';

import { useEffect, useRef, useState } from 'react';

import type { StayCheck } from '@/modules/reservations/desk-form';

import type { Guarded } from '../../_lib/member-action';
import { QUOTE_FAILED } from '../_lib/messages';
import { quoteAction } from '../actions';
import { type StayDraft, validRange } from './_lib/stay-draft';

/** Espera a pessoa parar de mexer antes de perguntar ao servidor. */
const DEBOUNCE_MS = 300;

export type StayCheckState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'done'; check: StayCheck };

/**
 * Cotação ao vivo de uma estadia (`quoteAction`, só leitura). Com debounce, e só a resposta
 * dos valores ATUAIS é usada: uma resposta antiga que chegue depois de uma mais nova é
 * descartada pela chave. Falha de rede vira mensagem; nunca fica "calculando" para sempre.
 */
export function useStayCheck(tenantSlug: string, draft: StayDraft): StayCheckState {
  const { roomTypeId, roomId, ratePlanId, checkIn, checkOut, adults, children } = draft;
  const key = [roomTypeId, roomId, ratePlanId, checkIn, checkOut, adults, children].join('|');
  const valid = Boolean(roomTypeId) && validRange({ checkIn, checkOut });
  const [result, setResult] = useState<{ key: string; value: Guarded<StayCheck> } | null>(null);
  const latest = useRef('');

  useEffect(() => {
    latest.current = key;
    if (!valid) return;
    const timer = setTimeout(() => {
      const form = new FormData();
      form.set('stays.0.roomTypeId', roomTypeId);
      form.set('stays.0.roomId', roomId);
      form.set('stays.0.ratePlanId', ratePlanId);
      form.set('stays.0.checkIn', checkIn);
      form.set('stays.0.checkOut', checkOut);
      form.set('stays.0.adults', String(adults));
      form.set('stays.0.children', String(children));
      void quoteAction(tenantSlug, null, form)
        .catch((): Guarded<StayCheck> => ({ ok: false, at: Date.now(), error: QUOTE_FAILED }))
        .then((value) => {
          if (latest.current === key) setResult({ key, value });
        });
    }, DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [key, valid, tenantSlug, roomTypeId, roomId, ratePlanId, checkIn, checkOut, adults, children]);

  if (!valid) return { status: 'idle' };
  if (result?.key !== key) return { status: 'loading' };
  return result.value.ok
    ? { status: 'done', check: result.value.value }
    : { status: 'error', message: result.value.error };
}
