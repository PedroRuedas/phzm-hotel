/**
 * Página da reserva do hóspede (`/reservar/<slug>/r/<token>`), sem sessão: o token é a
 * única credencial. A busca pelo token roda dentro do hotel do slug (`withTenant` + filtro
 * por `tenantId`), então o token de outro hotel nunca é encontrado: slug inexistente, token
 * malformado, token de outro hotel e token inexistente dão o mesmo `null` (a página responde
 * 404 igual nos quatro casos).
 *
 * A view mostra só o que o hóspede precisa para pagar e conferir: nada de id interno, o
 * e-mail mascarado e nenhum telefone. Os dados Pix do hotel saem só enquanto a reserva
 * está `PENDING` (depois disso não há o que pagar pela página).
 */
import { cache } from 'react';

import { getBrand } from '@/brands/registry';
import type { HotelBrand } from '@/brands/types';
import { fromDbDate, type LocalDate, diffDays, todayIn } from '@/lib/dates';
import { CancellationPolicy } from '@/modules/rates/policy';
import { getSettings, type SettingsView } from '@/modules/settings/settings';
import { isSlugFormat } from '@/modules/tenants/slug';
import { db } from '@/server/db/client';
import { withTenant } from '@/server/db/tenant';

import {
  enforceLimit,
  isPublicStatus,
  resolvePublicHotel,
  type PublicHotel,
} from './public-search';

/** O token tem 32 bytes em base64url: 43 caracteres de [A-Za-z0-9_-]. */
const TOKEN_FORMAT = /^[A-Za-z0-9_-]{43}$/;

/**
 * O polling da página de pagamento usa a MESMA chave e o mesmo limite da busca
 * (`booking:search:ip:<ip>`, 60 por minuto em `public-search.ts`): um IP não ganha uma
 * segunda cota consultando a reserva.
 */
const STATUS_LIMIT = 60;
const STATUS_WINDOW = 60;

export type PublicReservationStatus =
  'PENDING' | 'CONFIRMED' | 'CHECKED_IN' | 'CHECKED_OUT' | 'CANCELLED' | 'NO_SHOW' | 'EXPIRED';

export interface PublicReservationView {
  code: string;
  status: PublicReservationStatus;
  /** ISO 8601; null quando a reserva não tem prazo. */
  holdExpiresAt: string | null;
  /** Centavos. */
  depositAmount: number;
  /** Centavos. */
  total: number;
  stays: {
    roomTypeName: string;
    checkIn: LocalDate;
    checkOut: LocalDate;
    nights: number;
    adults: number;
    children: number;
  }[];
  guest: { name: string; email: string | null };
  /** Só enquanto `PENDING`. */
  pix: {
    key: string;
    keyType: NonNullable<SettingsView['pixKeyType']>;
    holderName: string | null;
  } | null;
  policy: CancellationPolicy;
  hotel: { name: string; brand: HotelBrand | null; whatsappContact: string | null };
}

/**
 * `joana.lima@gmail.com` → `j***@g***.com`: primeira letra do usuário e do domínio, e o
 * sufixo do domínio a partir do primeiro ponto.
 */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at <= 0) return '***';
  const user = email.slice(0, at);
  const domain = email.slice(at + 1);
  const dot = domain.indexOf('.');
  const host = dot === -1 ? domain : domain.slice(0, dot);
  const suffix = dot === -1 ? '' : domain.slice(dot);
  return `${user[0]}***@${host[0] ?? ''}***${suffix}`;
}

async function tenantIdBySlug(slug: string): Promise<string | null> {
  if (!isSlugFormat(slug)) return null;
  const rows = await db.$queryRaw<
    { id: string | null }[]
  >`select public.tenant_id_by_slug(${slug}) as id`;
  return rows[0]?.id ?? null;
}

/**
 * Reserva do site pelo token, dentro do hotel do slug. Não exige que o hotel ainda aceite
 * reservas pelo site: quem já reservou continua vendo a sua. Hotel suspenso ou restrito dá
 * `null`, como nas outras páginas públicas.
 */
export async function getPublicReservationView(
  slug: string,
  token: string,
): Promise<PublicReservationView | null> {
  if (!TOKEN_FORMAT.test(token)) return null;
  const tenantId = await tenantIdBySlug(slug);
  if (!tenantId) return null;

  return withTenant(tenantId, async (tx) => {
    const reservation = await tx.reservation.findFirst({
      where: { tenantId, publicToken: token },
      select: {
        code: true,
        status: true,
        holdExpiresAt: true,
        depositAmount: true,
        total: true,
        policySnapshot: true,
        guest: { select: { name: true, email: true } },
        stays: {
          orderBy: [{ checkIn: 'asc' }, { id: 'asc' }],
          select: {
            checkIn: true,
            checkOut: true,
            adults: true,
            children: true,
            room: { select: { roomType: { select: { name: true } } } },
          },
        },
      },
    });
    if (!reservation) return null;
    const tenant = await tx.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { name: true, brandKey: true, status: true },
    });
    if (!isPublicStatus(tenant.status)) return null;
    const settings = await getSettings(tx, tenantId);
    const pending = reservation.status === 'PENDING';

    return {
      code: reservation.code,
      status: reservation.status,
      holdExpiresAt: reservation.holdExpiresAt?.toISOString() ?? null,
      depositAmount: reservation.depositAmount,
      total: reservation.total,
      stays: reservation.stays.map((s) => {
        const checkIn = fromDbDate(s.checkIn);
        const checkOut = fromDbDate(s.checkOut);
        return {
          roomTypeName: s.room.roomType.name,
          checkIn,
          checkOut,
          nights: diffDays(checkIn, checkOut),
          adults: s.adults,
          children: s.children,
        };
      }),
      guest: {
        name: reservation.guest.name,
        email: reservation.guest.email ? maskEmail(reservation.guest.email) : null,
      },
      pix:
        pending && settings.pixKey && settings.pixKeyType
          ? {
              key: settings.pixKey,
              keyType: settings.pixKeyType,
              holderName: settings.pixHolderName,
            }
          : null,
      policy: CancellationPolicy.parse(reservation.policySnapshot),
      hotel: {
        name: tenant.name,
        brand: getBrand(tenant.brandKey),
        whatsappContact: settings.whatsappContact,
      },
    };
  });
}

/**
 * Só o status e o prazo, para o polling da página de pagamento. Consome o limite da busca
 * (`RateLimitedError`); token alheio ou inexistente → null.
 */
export async function getPublicReservationStatus(
  slug: string,
  token: string,
  ip: string,
): Promise<{ status: PublicReservationStatus; holdExpiresAt: string | null } | null> {
  await enforceLimit(`booking:search:ip:${ip}`, STATUS_LIMIT, STATUS_WINDOW);
  if (!TOKEN_FORMAT.test(token)) return null;
  const tenantId = await tenantIdBySlug(slug);
  if (!tenantId) return null;
  const row = await withTenant(tenantId, async (tx) => {
    const tenant = await tx.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { status: true },
    });
    if (!isPublicStatus(tenant.status)) return null;
    return tx.reservation.findFirst({
      where: { tenantId, publicToken: token },
      select: { status: true, holdExpiresAt: true },
    });
  });
  if (!row) return null;
  return { status: row.status, holdExpiresAt: row.holdExpiresAt?.toISOString() ?? null };
}

/**
 * Hotel da página de reservas e o "hoje" no fuso dele (mínimo das datas do formulário).
 * Memoizado por request (`cache`): `generateMetadata` e a página consultam o banco uma vez.
 */
export const getPublicBookingPage = cache(async function getPublicBookingPage(
  slug: string,
): Promise<(PublicHotel & { today: LocalDate }) | null> {
  const hotel = await resolvePublicHotel(slug);
  if (!hotel) return null;
  const tenant = await withTenant(hotel.tenantId, (tx) =>
    tx.tenant.findUniqueOrThrow({ where: { id: hotel.tenantId }, select: { timezone: true } }),
  );
  // Só para o mínimo do campo de data: a busca e a reserva conferem de novo no servidor.
  return { ...hotel, today: todayIn(tenant.timezone, new Date()) };
});
