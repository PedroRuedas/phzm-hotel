'use server';

import { refresh } from 'next/cache';
import { redirect } from 'next/navigation';
import { z, ZodError } from 'zod';

import { normalizeBrPhone } from '@/lib/phone';
import {
  CPF_INVALID,
  CPF_REQUIRED,
  createPublicReservation,
  type PublicReservationInput,
} from '@/modules/booking/public-booking';
import {
  retryPublicPix,
  submitPayerAndCreatePix,
  type PayerInput,
  type PublicPixResult,
} from '@/modules/booking/public-pix';
import {
  searchAvailability,
  type SearchInput,
  type SearchResult,
} from '@/modules/booking/public-search';
import { SubscriptionRestrictedError } from '@/modules/billing/gates';
import { isValidCpf } from '@/modules/payments/cpf';
import { InvalidStayError } from '@/modules/rates/quote';
import { NotFoundError } from '@/server/auth/errors';
import { publicClientIp } from '@/server/http/client-ip';
import { RateLimitedError } from '@/server/security/rate-limit';

import {
  type BookingField,
  type CreateReservationFailure,
  GENERIC,
  RESTRICTED_NOTICE,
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
    if (error instanceof SubscriptionRestrictedError)
      return { ok: false, error: RESTRICTED_NOTICE };
    console.error('searchAction: falha na busca', error);
    return { ok: false, error: GENERIC };
  }
}

const GUEST_MESSAGES: Record<BookingField, string> = {
  name: 'Informe seu nome.',
  phone: 'Informe um WhatsApp com DDD, como (11) 98765-4321.',
  email: 'Informe um e-mail válido, como voce@email.com.',
  cpf: CPF_INVALID,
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
  // Só vem do formulário do hotel do Mercado Pago; se veio, confere já, antes de gastar o
  // limite de reservas do IP (o serviço confere de novo pelo modo do hotel).
  if (typeof guest.cpf === 'string') {
    if (guest.cpf.trim() === '') fieldErrors.cpf = CPF_REQUIRED;
    else if (!isValidCpf(guest.cpf)) fieldErrors.cpf = GUEST_MESSAGES.cpf;
  }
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
      // CPF exigido pelo hotel do Mercado Pago (o serviço confere com o modo do hotel).
      const cpfIssue = error.issues.find((i) => i.path.join('.') === 'guest.cpf');
      if (cpfIssue) {
        return {
          ok: false,
          error: 'Confira os campos destacados.',
          fieldErrors: { cpf: cpfIssue.message },
        };
      }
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

type PayerField = 'cpf' | 'email';

export type PixActionResult =
  { ok: true } | { ok: false; error: string; fieldErrors?: Partial<Record<PayerField, string>> };

const NOT_FOUND = 'Não encontramos esta reserva. Confira o link que você recebeu.';

/** Resultado do serviço → mensagem; quando a tela muda (Pix pronto, falhou, reserva mudou), recarrega. */
function pixOutcome(result: PublicPixResult | null): PixActionResult {
  if (!result) return { ok: false, error: NOT_FOUND };
  if (result.ok) {
    refresh();
    return { ok: true };
  }
  switch (result.reason) {
    case 'NEEDS_PAYER':
      return {
        ok: false,
        error: 'Informe o CPF de quem vai pagar o Pix.',
        fieldErrors: { cpf: 'Informe o CPF de quem vai pagar o Pix.' },
      };
    case 'MP_FAILED':
      refresh();
      return { ok: false, error: 'Não conseguimos gerar o Pix agora. Tente de novo em instantes.' };
    case 'NO_MP':
      refresh();
      return {
        ok: false,
        error: 'O hotel não está recebendo Pix pelo Mercado Pago agora. Fale com o hotel.',
      };
    case 'NOT_PENDING':
    case 'NOT_PAYABLE':
      refresh();
      return { ok: false, error: 'Esta reserva não está mais esperando o sinal.' };
  }
}

function pixFailure(error: unknown, where: string): PixActionResult {
  if (error instanceof ZodError) {
    const fieldErrors: Partial<Record<PayerField, string>> = {};
    for (const issue of error.issues) {
      const field = issue.path[0];
      if (field === 'cpf' || field === 'email') {
        // Só as mensagens nossas (em português) chegam ao hóspede, nunca o texto do Zod.
        fieldErrors[field] ??= field === 'email' ? GUEST_MESSAGES.email : GUEST_MESSAGES.cpf;
      }
    }
    return { ok: false, error: 'Confira os campos destacados.', fieldErrors };
  }
  if (error instanceof RateLimitedError) return { ok: false, error: error.message };
  console.error(`${where}: falha ao gerar o Pix`, error instanceof Error ? error.name : error);
  return { ok: false, error: GENERIC };
}

/**
 * Tela da reserva sem Pix ainda (link do balcão): o hóspede informa o CPF (e o e-mail, se o
 * cadastro não tem) e o Pix do Mercado Pago é gerado. Sem sessão: o token é a credencial;
 * limite por IP e todas as recusas ficam no serviço (`submitPayerAndCreatePix`).
 */
export async function submitPayerAction(
  tenantSlug: string,
  token: string,
  input: PayerInput,
): Promise<PixActionResult> {
  try {
    if (!isRecord(input)) return { ok: false, error: BAD_INPUT };
    return pixOutcome(
      await submitPayerAndCreatePix(tenantSlug, token, input, await publicClientIp()),
    );
  } catch (error) {
    return pixFailure(error, 'submitPayerAction');
  }
}

/** "Tentar de novo" depois de uma falha do Mercado Pago, com o pagador já guardado. */
export async function retryPixAction(tenantSlug: string, token: string): Promise<PixActionResult> {
  try {
    return pixOutcome(await retryPublicPix(tenantSlug, token, await publicClientIp()));
  } catch (error) {
    return pixFailure(error, 'retryPixAction');
  }
}
