/**
 * Recusas da reserva pública em mensagens para o hóspede. Fora do `actions.ts` (que só pode
 * exportar funções assíncronas) para ter teste de unidade.
 */
import { SubscriptionRestrictedError } from '@/modules/billing/gates';
import { PublicPlanError } from '@/modules/booking/public-booking';
import { InvalidStayError } from '@/modules/rates/quote';
import { RoomUnavailableError } from '@/modules/reservations/occupancy';
import { MinStayError, ReservationConflictError } from '@/modules/reservations/shared';
import { NotFoundError } from '@/server/auth/errors';
import { RateLimitedError } from '@/server/security/rate-limit';

export type BookingField = 'name' | 'phone' | 'email' | 'cpf' | 'consent';

export interface CreateReservationFailure {
  ok: false;
  error: string;
  fieldErrors?: Partial<Record<BookingField, string>>;
  /** O carrinho ficou velho (quarto tomado, tarifa saiu do site): buscar de novo. */
  stale?: boolean;
}

export const UNAVAILABLE = 'Este hotel não está recebendo reservas pelo site agora.';
export const GENERIC = 'Não foi possível concluir agora. Tente de novo em instantes.';
/** Hotel com a assinatura restrita: a vitrine fica no ar, sem reserva nova. */
export const RESTRICTED_NOTICE =
  'Reservas indisponíveis no momento. Fale com o hotel pelo WhatsApp ou telefone.';

/** Erro conhecido do serviço → resultado da action; desconhecido → `null` (quem chama loga). */
export function reservationFailure(error: unknown): CreateReservationFailure | null {
  if (error instanceof RoomUnavailableError) {
    return {
      ok: false,
      error: `${error.message} Alguém reservou antes; busque de novo para ver o que está livre.`,
      stale: true,
    };
  }
  if (error instanceof ReservationConflictError) {
    return { ok: false, error: 'Muita gente reservando agora; tente de novo.' };
  }
  if (error instanceof PublicPlanError) return { ok: false, error: error.message, stale: true };
  if (error instanceof MinStayError || error instanceof InvalidStayError) {
    return { ok: false, error: error.message, stale: true };
  }
  if (error instanceof SubscriptionRestrictedError) return { ok: false, error: RESTRICTED_NOTICE };
  if (error instanceof RateLimitedError) return { ok: false, error: error.message };
  if (error instanceof NotFoundError) return { ok: false, error: UNAVAILABLE };
  return null;
}
