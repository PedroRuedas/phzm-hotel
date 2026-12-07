'use server';

import { redirect } from 'next/navigation';
import { ZodError } from 'zod';

import { normalizeBrPhone } from '@/lib/phone';
import {
  PublicPlanError,
  createPublicReservation,
  type PublicReservationInput,
} from '@/modules/booking/public-booking';
import {
  searchAvailability,
  type SearchInput,
  type SearchResult,
} from '@/modules/booking/public-search';
import { InvalidStayError } from '@/modules/rates/quote';
import { RoomUnavailableError } from '@/modules/reservations/occupancy';
import { MinStayError } from '@/modules/reservations/shared';
import { NotFoundError } from '@/server/auth/errors';
import { publicClientIp } from '@/server/http/client-ip';
import { RateLimitedError } from '@/server/security/rate-limit';

/**
 * Actions da página pública de reservas: sem sessão (o hóspede não tem conta), por isso sem
 * `requireMembership`. A proteção é a do serviço: hotel resolvido pelo slug, preço sempre
 * recalculado no servidor e limites por IP (o IP vem de `publicClientIp`, que não confia nos
 * itens que o cliente põe no `x-forwarded-for`).
 */

export type SearchActionResult =
  | { ok: true; result: SearchResult }
  | { ok: false; error: string; fieldErrors?: Partial<Record<'checkIn' | 'checkOut', string>> };

export type BookingField = 'name' | 'phone' | 'email' | 'consent';

export interface CreateReservationFailure {
  ok: false;
  error: string;
  fieldErrors?: Partial<Record<BookingField, string>>;
  /** O carrinho ficou velho (quarto tomado, tarifa saiu do site): buscar de novo. */
  stale?: boolean;
}

const UNAVAILABLE = 'Este hotel não está recebendo reservas pelo site agora.';
const GENERIC = 'Não foi possível concluir agora. Tente de novo em instantes.';

function firstIssue(error: ZodError, fallback: string): string {
  return error.issues[0]?.message ?? fallback;
}

export async function searchAction(
  tenantSlug: string,
  input: SearchInput,
): Promise<SearchActionResult> {
  try {
    const result = await searchAvailability(tenantSlug, input, await publicClientIp());
    return { ok: true, result };
  } catch (error) {
    if (error instanceof ZodError) {
      const fieldErrors: Partial<Record<'checkIn' | 'checkOut', string>> = {};
      for (const issue of error.issues) {
        const field = issue.path[0];
        if (field === 'checkIn' || field === 'checkOut') fieldErrors[field] ??= issue.message;
      }
      return { ok: false, error: firstIssue(error, 'Confira as datas.'), fieldErrors };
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

const GUEST_MESSAGES: Record<Exclude<BookingField, 'consent'>, string> = {
  name: 'Informe seu nome.',
  phone: 'Informe um WhatsApp com DDD, como (11) 98765-4321.',
  email: 'Informe um e-mail válido, como voce@email.com.',
};

/**
 * Cria a reserva e leva o hóspede à página de pagamento. Só volta (com o erro) quando não
 * deu para criar; em sucesso, `redirect` para `/reservar/<slug>/r/<token>`.
 */
export async function createReservationAction(
  tenantSlug: string,
  input: PublicReservationInput,
): Promise<CreateReservationFailure> {
  const phone = normalizeBrPhone(String(input.guest?.phone ?? ''));
  if (!phone) {
    return { ok: false, error: GUEST_MESSAGES.phone, fieldErrors: { phone: GUEST_MESSAGES.phone } };
  }

  let token: string;
  try {
    ({ token } = await createPublicReservation(
      tenantSlug,
      { ...input, guest: { ...input.guest, phone } },
      await publicClientIp(),
    ));
  } catch (error) {
    if (error instanceof ZodError) {
      const fieldErrors: Partial<Record<BookingField, string>> = {};
      for (const issue of error.issues) {
        const [head, field] = issue.path;
        if (head === 'guest' && (field === 'name' || field === 'phone' || field === 'email')) {
          fieldErrors[field] ??= GUEST_MESSAGES[field];
        } else if (head === 'consent') {
          fieldErrors.consent ??= 'Para reservar, aceite a política de reserva e de privacidade.';
        }
      }
      if (Object.keys(fieldErrors).length > 0) {
        return { ok: false, error: 'Confira os campos destacados.', fieldErrors };
      }
      return { ok: false, error: 'Confira os quartos escolhidos e busque de novo.', stale: true };
    }
    if (error instanceof RoomUnavailableError) {
      return {
        ok: false,
        error: `${error.message} Alguém reservou antes; busque de novo para ver o que está livre.`,
        stale: true,
      };
    }
    if (error instanceof PublicPlanError) return { ok: false, error: error.message, stale: true };
    if (error instanceof MinStayError || error instanceof InvalidStayError) {
      return { ok: false, error: error.message, stale: true };
    }
    if (error instanceof RateLimitedError) return { ok: false, error: error.message };
    if (error instanceof NotFoundError) return { ok: false, error: UNAVAILABLE };
    console.error('createReservationAction: falha ao criar a reserva', error);
    return { ok: false, error: GENERIC };
  }
  redirect(`/reservar/${tenantSlug}/r/${token}`);
}
