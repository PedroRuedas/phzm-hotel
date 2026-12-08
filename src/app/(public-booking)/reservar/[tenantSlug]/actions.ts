'use server';

import { redirect } from 'next/navigation';
import { z, ZodError } from 'zod';

import { normalizeBrPhone } from '@/lib/phone';
import {
  createPublicReservation,
  type PublicReservationInput,
} from '@/modules/booking/public-booking';
import {
  searchAvailability,
  type SearchInput,
  type SearchResult,
} from '@/modules/booking/public-search';
import { InvalidStayError } from '@/modules/rates/quote';
import { NotFoundError } from '@/server/auth/errors';
import { publicClientIp } from '@/server/http/client-ip';
import { RateLimitedError } from '@/server/security/rate-limit';

import {
  type BookingField,
  type CreateReservationFailure,
  GENERIC,
  UNAVAILABLE,
  reservationFailure,
} from './_lib/errors';

/**
 * Actions da página pública de reservas: sem sessão (o hóspede não tem conta), por isso sem
 * `requireMembership`. A proteção é a do serviço: hotel resolvido pelo slug, preço sempre
 * recalculado no servidor e limites por IP (o IP vem de `publicClientIp`, que não confia nos
 * itens que o cliente põe no `x-forwarded-for`). Toda mensagem devolvida é em português:
 * nada do texto padrão do Zod chega ao hóspede.
 */

type DateField = 'checkIn' | 'checkOut';

export type SearchActionResult =
  | { ok: true; result: SearchResult }
  | { ok: false; error: string; fieldErrors?: Partial<Record<DateField, string>> };

const PEOPLE = 'Confira as datas e o número de pessoas.';
const EMPTY_DATE: Record<DateField, string> = {
  checkIn: 'Escolha a data de entrada.',
  checkOut: 'Escolha a data de saída.',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function searchAction(
  tenantSlug: string,
  input: SearchInput,
): Promise<SearchActionResult> {
  if (!isRecord(input)) return { ok: false, error: PEOPLE };
  const empty: Partial<Record<DateField, string>> = {};
  for (const field of ['checkIn', 'checkOut'] as const) {
    if (typeof input[field] !== 'string' || input[field] === '') empty[field] = EMPTY_DATE[field];
  }
  const firstEmpty = Object.values(empty)[0];
  if (firstEmpty) return { ok: false, error: firstEmpty, fieldErrors: empty };

  try {
    const result = await searchAvailability(tenantSlug, input, await publicClientIp());
    return { ok: true, result };
  } catch (error) {
    if (error instanceof ZodError) {
      const fieldErrors: Partial<Record<DateField, string>> = {};
      for (const issue of error.issues) {
        const field = issue.path[0];
        // Só as mensagens nossas (refinamentos de data, em português) vão para o campo.
        if ((field === 'checkIn' || field === 'checkOut') && issue.code === 'custom') {
          fieldErrors[field] ??= issue.message;
        }
      }
      const first = Object.values(fieldErrors)[0];
      return first ? { ok: false, error: first, fieldErrors } : { ok: false, error: PEOPLE };
    }
    if (error instanceof InvalidStayError) {
      return { ok: false, error: error.message, fieldErrors: { checkIn: error.message } };
    }
    if (error instanceof RateLimitedError) return { ok: false, error: error.message };
    if (error instanceof NotFoundError) return { ok: false, error: UNAVAILABLE };
    console.error('searchAction: falha na busca', error);
    return { ok: false, error: GENERIC };
  }
}

const GUEST_MESSAGES: Record<BookingField, string> = {
  name: 'Informe seu nome.',
  phone: 'Informe um WhatsApp com DDD, como (11) 98765-4321.',
  email: 'Informe um e-mail válido, como voce@email.com.',
  consent: 'Para reservar, aceite a política de reserva e de privacidade.',
};

const BAD_INPUT = 'Confira os dados e tente de novo.';
const nameSchema = z.string().trim().min(1).max(120);
const emailSchema = z.string().trim().pipe(z.email().max(254));

/**
 * Confere todos os dados do hóspede de uma vez (cada erro no seu campo) e devolve o WhatsApp
 * normalizado. O serviço valida de novo; aqui é para o hóspede ver tudo o que falta junto.
 */
function checkGuest(
  input: Record<string, unknown>,
  guest: Record<string, unknown>,
): { phone: string } | { fieldErrors: Partial<Record<BookingField, string>> } {
  const fieldErrors: Partial<Record<BookingField, string>> = {};
  if (!nameSchema.safeParse(guest.name).success) fieldErrors.name = GUEST_MESSAGES.name;
  const phone = typeof guest.phone === 'string' ? normalizeBrPhone(guest.phone) : null;
  if (!phone) fieldErrors.phone = GUEST_MESSAGES.phone;
  if (!emailSchema.safeParse(guest.email).success) fieldErrors.email = GUEST_MESSAGES.email;
  if (input.consent !== true) fieldErrors.consent = GUEST_MESSAGES.consent;
  return phone && Object.keys(fieldErrors).length === 0 ? { phone } : { fieldErrors };
}

/**
 * Cria a reserva e leva o hóspede à página de pagamento. Só volta (com o erro) quando não
 * deu para criar; em sucesso, `redirect` para `/reservar/<slug>/r/<token>`.
 */
export async function createReservationAction(
  tenantSlug: string,
  input: PublicReservationInput,
): Promise<CreateReservationFailure> {
  let token: string;
  try {
    if (!isRecord(input) || !isRecord(input.guest)) return { ok: false, error: BAD_INPUT };
    const checked = checkGuest(input, input.guest);
    if ('fieldErrors' in checked) {
      return {
        ok: false,
        error: 'Confira os campos destacados.',
        fieldErrors: checked.fieldErrors,
      };
    }
    ({ token } = await createPublicReservation(
      tenantSlug,
      { ...input, guest: { ...input.guest, phone: checked.phone } },
      await publicClientIp(),
    ));
  } catch (error) {
    if (error instanceof ZodError) {
      // Os dados do hóspede já passaram; sobra o carrinho (quartos, datas, pessoas).
      return { ok: false, error: 'Confira os quartos escolhidos e busque de novo.', stale: true };
    }
    const known = reservationFailure(error);
    if (known) return known;
    console.error('createReservationAction: falha ao criar a reserva', error);
    return { ok: false, error: GENERIC };
  }
  redirect(`/reservar/${tenantSlug}/r/${token}`);
}
