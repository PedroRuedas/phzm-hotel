/**
 * Pix do Mercado Pago pedido na página da reserva (`/reservar/<slug>/r/<token>`), sem sessão:
 * o token é a credencial, buscado só dentro do hotel do slug (token alheio, inexistente ou
 * malformado → `null`, a página responde 404 igual).
 *
 * - `submitPayerAndCreatePix`: reserva ainda sem Pix (link do balcão, ou hotel que ligou o MP
 *   depois). O hóspede informa o CPF (e o e-mail, se faltar no cadastro); o CPF é guardado
 *   cifrado e o Pix é gerado.
 * - `retryPublicPix`: "Tentar de novo" depois de uma falha do MP, com o pagador já guardado.
 *
 * As duas gastam o MESMO limite da busca e do polling (`enforceSearchLimit`, 60 por IP por
 * minuto) e só agem em reserva `PENDING`.
 */
import { z } from 'zod';

import { isValidCpf, normalizeCpf } from '@/modules/payments/cpf';
import { getMpAccess } from '@/modules/payments/mp-access';
import {
  ensurePixForReservation,
  type EnsurePixResult,
  type PixDeps,
} from '@/modules/payments/pix';
import { withTenant } from '@/server/db/tenant';
import { sealSecret } from '@/server/security/secrets';

import { CPF_INVALID, fieldError } from './public-booking';
import { isPublicTokenFormat } from './public-reservation-view';
import { enforceSearchLimit, isPublicStatus, tenantIdBySlug } from './public-search';

export const EMAIL_REQUIRED = 'Informe um e-mail válido, como voce@email.com.';

const payerInput = z.object({
  cpf: z
    .string()
    .trim()
    .max(20)
    .refine((v) => isValidCpf(v), { message: CPF_INVALID }),
  email: z
    .string()
    .trim()
    .pipe(z.email({ message: EMAIL_REQUIRED }).max(254))
    .optional()
    .or(z.literal('').transform(() => undefined)),
});

export type PayerInput = z.input<typeof payerInput>;

export type PublicPixResult = EnsurePixResult | { ok: false; reason: 'NOT_PENDING' };

type Found = {
  tenantId: string;
  reservationId: string;
  status: string;
  guestId: string;
  guestEmail: string | null;
};

/** Reserva do token dentro do hotel do slug (hotel fora do ar → `null`, como a página). */
async function findByToken(slug: string, token: string): Promise<Found | null> {
  if (!isPublicTokenFormat(token)) return null;
  const tenantId = await tenantIdBySlug(slug);
  if (!tenantId) return null;
  return withTenant(tenantId, async (tx) => {
    const tenant = await tx.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { status: true },
    });
    if (!isPublicStatus(tenant.status)) return null;
    const r = await tx.reservation.findFirst({
      where: { tenantId, publicToken: token },
      select: { id: true, status: true, guestId: true, guest: { select: { email: true } } },
    });
    if (!r) return null;
    return {
      tenantId,
      reservationId: r.id,
      status: r.status,
      guestId: r.guestId,
      guestEmail: r.guest.email,
    };
  });
}

/**
 * Pagador informado na tela do token. Recusas: CPF inválido ou e-mail faltando → `ZodError`
 * em português (nada gravado); limite → `RateLimitedError`; token fora do hotel → `null`;
 * reserva fora de `PENDING` → `NOT_PENDING`. Depois, o resultado de `ensurePixForReservation`.
 */
export async function submitPayerAndCreatePix(
  slug: string,
  token: string,
  rawInput: PayerInput,
  ip: string,
  deps: PixDeps = {},
): Promise<PublicPixResult | null> {
  const input = payerInput.parse(rawInput);
  await enforceSearchLimit(ip);
  const found = await findByToken(slug, token);
  if (!found) return null;
  if (found.status !== 'PENDING') return { ok: false, reason: 'NOT_PENDING' };
  const email = found.guestEmail ?? input.email;
  if (!email) throw fieldError(['email'], EMAIL_REQUIRED);
  // Sem a conta do MP de pé, o CPF não serve para nada: não guarda.
  if (!(await getMpAccess(found.tenantId, { now: deps.now })))
    return { ok: false, reason: 'NO_MP' };
  const cpf = normalizeCpf(input.cpf);

  const hasOpenQr = await withTenant(found.tenantId, async (tx) => {
    // Já existe um Pix aberto com QR: o pagador dele é o que vale, nada a regravar.
    const open = await tx.payment.findFirst({
      where: {
        tenantId: found.tenantId,
        reservationId: found.reservationId,
        method: 'PIX_MP',
        status: 'PENDING',
        qrCode: { not: null },
      },
      select: { id: true },
    });
    if (open) return true;
    // O CPF mais recente vale; o e-mail do cadastro não é trocado, só preenchido se faltava.
    await tx.guest.updateMany({
      where: { tenantId: found.tenantId, id: found.guestId },
      data: { cpfEnc: sealSecret(cpf), ...(found.guestEmail ? {} : { email }) },
    });
    return false;
  });
  // Com QR aberto, `ensurePixForReservation` só devolve o Pix existente.
  return ensurePixForReservation(
    found.tenantId,
    found.reservationId,
    hasOpenQr ? undefined : { cpf, email },
    deps,
  );
}

/** "Tentar de novo": mesmo limite e as mesmas recusas, com o pagador já guardado. */
export async function retryPublicPix(
  slug: string,
  token: string,
  ip: string,
  deps: PixDeps = {},
): Promise<PublicPixResult | null> {
  await enforceSearchLimit(ip);
  const found = await findByToken(slug, token);
  if (!found) return null;
  if (found.status !== 'PENDING') return { ok: false, reason: 'NOT_PENDING' };
  return ensurePixForReservation(found.tenantId, found.reservationId, undefined, deps);
}
