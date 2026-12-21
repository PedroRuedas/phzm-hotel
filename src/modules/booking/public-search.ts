/**
 * Página pública de reservas, sem sessão: qual hotel atende pelo slug e a busca de
 * disponibilidade com preço. A criação da reserva fica em `public-booking.ts`.
 *
 * Usa o papel da aplicação (como `getPublicBrand`): o slug vira id pela função SECURITY
 * DEFINER `tenant_id_by_slug`, e tudo o mais roda em `withTenant` daquele hotel.
 */
import { z } from 'zod';

import { getBrand } from '@/brands/registry';
import type { HotelBrand } from '@/brands/types';
import { todayIn, type LocalDate } from '@/lib/dates';
import { SubscriptionRestrictedError } from '@/modules/billing/gates';
import { InvalidStayError, quoteStay } from '@/modules/rates/quote';
import { CancellationPolicy, getPricingContext } from '@/modules/rates/rates';
import { findAvailableRooms } from '@/modules/reservations/occupancy';
import { checkOutAfterCheckIn, localDate, notTooLong } from '@/modules/reservations/shared';
import { getMpAccess } from '@/modules/payments/mp-access';
import { paymentModeOf, type PaymentMode } from '@/modules/payments/pix';
import { getSettings, type SettingsView } from '@/modules/settings/settings';
import { isSlugFormat } from '@/modules/tenants/slug';
import { NotFoundError } from '@/server/auth/errors';
import { db } from '@/server/db/client';
import { withTenant, type TenantTx } from '@/server/db/tenant';
import { RateLimitedError, consumeRateLimit } from '@/server/security/rate-limit';

/** O que a página pública pode mostrar das configurações do hotel, e nada mais. */
export type PublicSettings = Pick<
  SettingsView,
  | 'depositType'
  | 'depositValue'
  | 'siteHoldMinutes'
  | 'pixKey'
  | 'pixKeyType'
  | 'pixHolderName'
  | 'whatsappContact'
  | 'addressLine'
  | 'publicDescription'
>;

export interface PublicHotel {
  tenantId: string;
  name: string;
  brand: HotelBrand | null;
  settings: PublicSettings;
  /** Como o hóspede paga o sinal: Pix do Mercado Pago (QR) ou a chave Pix manual. */
  paymentMode: Exclude<PaymentMode, 'NONE'>;
  /** Falso em `RESTRICTED`: a vitrine fica no ar, mas sem busca nem reserva nova. */
  bookable: boolean;
}

/**
 * Situações do hotel em que o site atende: em teste, ativo, em atraso (carência) e restrito.
 * No restrito a vitrine fica no ar sem vender (`bookable: false`), e o hóspede ainda paga o
 * que já reservou. Suspenso some do site como se não existisse (o mesmo `null` dos outros casos).
 */
const PUBLIC_STATUSES: readonly string[] = ['TRIAL', 'ACTIVE', 'PAST_DUE', 'RESTRICTED'];

/** Vale também para o Pix do hóspede (`public-pix.ts`). */
export function isPublicStatus(status: string): boolean {
  return PUBLIC_STATUSES.includes(status);
}

/** Página da reserva do hóspede: as situações do site e também o suspenso, só leitura (D11). */
export function isReservationViewStatus(status: string): boolean {
  return isPublicStatus(status) || status === 'SUSPENDED';
}

const SEARCH_LIMIT = 60;
const SEARCH_WINDOW = 60;

/** Consome o limite da chave ou lança `RateLimitedError` (tentativa bloqueada não conta). */
export async function enforceLimit(key: string, limit: number, windowSeconds: number) {
  const { allowed, retryAfterSeconds } = await consumeRateLimit(key, limit, windowSeconds);
  if (!allowed) throw new RateLimitedError(retryAfterSeconds);
}

/**
 * Limite de consultas públicas por IP: 60 por minuto, na chave `booking:search:ip:<ip>`.
 * A busca e o polling da página da reserva dividem a mesma cota.
 */
export async function enforceSearchLimit(ip: string): Promise<void> {
  await enforceLimit(`booking:search:ip:${ip}`, SEARCH_LIMIT, SEARCH_WINDOW);
}

function toPublic(s: SettingsView): PublicSettings {
  return {
    depositType: s.depositType,
    depositValue: s.depositValue,
    siteHoldMinutes: s.siteHoldMinutes,
    pixKey: s.pixKey,
    pixKeyType: s.pixKeyType,
    pixHolderName: s.pixHolderName,
    whatsappContact: s.whatsappContact,
    addressLine: s.addressLine,
    publicDescription: s.publicDescription,
  };
}

/**
 * Id do hotel do slug, sem sessão (função `tenant_id_by_slug`), ou `null` para slug fora do
 * formato ou inexistente. Fonte única da busca, da reserva e da página da reserva.
 */
export async function tenantIdBySlug(slug: string): Promise<string | null> {
  if (!isSlugFormat(slug)) return null;
  const rows = await db.$queryRaw<
    { id: string | null }[]
  >`select public.tenant_id_by_slug(${slug}) as id`;
  return rows[0]?.id ?? null;
}

/**
 * Hotel que aceita reserva pelo site: reserva pelo site ligada e um jeito de receber o sinal
 * (conta do Mercado Pago conectada ou chave Pix com o tipo). Restrito volta com
 * `bookable: false`. Slug fora do formato, inexistente, suspenso, com o site desligado ou sem
 * como receber dão o mesmo `null`
 * (não serve para descobrir quais hotéis existem nem como estão configurados).
 */
export async function resolvePublicHotel(slug: string): Promise<PublicHotel | null> {
  const tenantId = await tenantIdBySlug(slug);
  if (!tenantId) return null;

  const found = await withTenant(tenantId, async (tx) => {
    const tenant = await tx.tenant.findUnique({
      where: { id: tenantId },
      select: { name: true, brandKey: true, status: true },
    });
    if (!tenant || !isPublicStatus(tenant.status)) return null;
    const settings = await getSettings(tx, tenantId);
    if (!settings.publicBookingEnabled) return null;
    return { tenant, settings };
  });
  if (!found) return null;
  // Fora da transação: `getMpAccess` abre a sua (e pode marcar a conexão vencida).
  const paymentMode = paymentModeOf((await getMpAccess(tenantId)) !== null, found.settings);
  if (paymentMode === 'NONE') return null;
  return {
    tenantId,
    name: found.tenant.name,
    brand: getBrand(found.tenant.brandKey),
    settings: toPublic(found.settings),
    paymentMode,
    bookable: found.tenant.status !== 'RESTRICTED',
  };
}

/**
 * Hotel da página de reservas e o "hoje" no fuso dele (mínimo dos campos de data). Só para
 * a interface: a busca e a reserva conferem as datas de novo no servidor.
 */
export async function getPublicBookingPage(
  slug: string,
  deps: { now?: () => Date } = {},
): Promise<(PublicHotel & { today: LocalDate }) | null> {
  const hotel = await resolvePublicHotel(slug);
  if (!hotel) return null;
  const tenant = await withTenant(hotel.tenantId, (tx) =>
    tx.tenant.findUniqueOrThrow({ where: { id: hotel.tenantId }, select: { timezone: true } }),
  );
  const now = (deps.now ?? (() => new Date()))();
  return { ...hotel, today: todayIn(tenant.timezone, now) };
}

/** Mesmo erro de um hotel inexistente: a página responde 404. */
export async function requirePublicHotel(slug: string): Promise<PublicHotel> {
  const hotel = await resolvePublicHotel(slug);
  if (!hotel) throw new NotFoundError();
  return hotel;
}

/** Entrada antes de hoje no fuso do hotel não vende (nem na busca, nem na reserva). */
export async function assertNotPast(
  tx: TenantTx,
  tenantId: string,
  checkIns: readonly LocalDate[],
  now: Date,
): Promise<void> {
  const tenant = await tx.tenant.findUniqueOrThrow({
    where: { id: tenantId },
    select: { timezone: true },
  });
  const today = todayIn(tenant.timezone, now);
  if (checkIns.some((d) => d < today)) {
    throw new InvalidStayError('A data de entrada não pode ser antes de hoje.');
  }
}

const searchInput = z
  .object({
    checkIn: localDate,
    checkOut: localDate,
    adults: z.number().int().min(1).max(20),
    children: z.number().int().min(0).max(20).default(0),
  })
  .refine(...checkOutAfterCheckIn)
  .refine(...notTooLong);

export type SearchInput = z.input<typeof searchInput>;

export interface SearchPlan {
  ratePlanId: string;
  name: string;
  /** Total da estadia em centavos, pelo `quoteStay`. */
  total: number;
  /** Número de noites. */
  nights: number;
  minStay: number;
  minStayViolated: boolean;
  policy: CancellationPolicy;
}

export interface SearchRoomType {
  roomTypeId: string;
  name: string;
  description: string | null;
  photos: string[];
  maxOccupancy: number;
  /** Quartos ativos livres nas datas. */
  available: number;
  guestPicksUnit: boolean;
  /** Só nos tipos em que o hóspede escolhe a unidade. */
  units?: { roomId: string; name: string }[];
  plans: SearchPlan[];
}

export interface SearchResult {
  checkIn: LocalDate;
  checkOut: LocalDate;
  adults: number;
  children: number;
  roomTypes: SearchRoomType[];
}

/**
 * Disponibilidade com preço, por tipo de quarto: só tipos com quarto ativo livre nas datas,
 * que comportam o grupo e têm plano ativo e `publicVisible`. Limite: 60 buscas por IP por
 * minuto (`RateLimitedError`). Hotel que não atende pelo site → `NotFoundError`; restrito
 * (vitrine sem venda) → `SubscriptionRestrictedError`.
 */
export async function searchAvailability(
  slug: string,
  rawInput: SearchInput,
  ip: string,
  deps: { now?: () => Date } = {},
): Promise<SearchResult> {
  // Zod antes do limite: entrada inválida não gasta a cota do IP.
  const input = searchInput.parse(rawInput);
  await enforceSearchLimit(ip);
  const { tenantId, bookable } = await requirePublicHotel(slug);
  if (!bookable) throw new SubscriptionRestrictedError();
  const now = (deps.now ?? (() => new Date()))();
  const { checkIn, checkOut, adults, children } = input;

  return withTenant(tenantId, async (tx) => {
    await assertNotPast(tx, tenantId, [checkIn], now);
    const types = await tx.roomType.findMany({
      where: { tenantId, maxOccupancy: { gte: adults + children } },
      orderBy: [{ basePrice: 'asc' }, { name: 'asc' }],
      select: {
        id: true,
        name: true,
        description: true,
        photos: true,
        maxOccupancy: true,
        guestPicksUnit: true,
      },
    });
    const free = await findAvailableRooms(tx, { tenantId, startDate: checkIn, endDate: checkOut });
    const plans = await tx.ratePlan.findMany({
      where: {
        tenantId,
        active: true,
        publicVisible: true,
        roomTypeId: { in: types.map((t) => t.id) },
      },
      orderBy: [{ createdAt: 'asc' }, { name: 'asc' }],
      select: { id: true, roomTypeId: true, name: true, cancellationPolicy: true },
    });

    const roomTypes: SearchRoomType[] = [];
    for (const type of types) {
      const units = free.filter((r) => r.roomTypeId === type.id);
      const typePlans = plans.filter((p) => p.roomTypeId === type.id);
      if (units.length === 0 || typePlans.length === 0) continue;
      const priced: SearchPlan[] = [];
      for (const plan of typePlans) {
        const ctx = await getPricingContext(tx, {
          tenantId,
          roomTypeId: type.id,
          ratePlanId: plan.id,
          checkIn,
          checkOut,
        });
        const quote = quoteStay({ ...ctx, checkIn, checkOut, adults, children });
        priced.push({
          ratePlanId: plan.id,
          name: plan.name,
          total: quote.total,
          nights: quote.nights.length,
          minStay: quote.minStay,
          minStayViolated: quote.minStayViolated,
          policy: CancellationPolicy.parse(plan.cancellationPolicy),
        });
      }
      roomTypes.push({
        roomTypeId: type.id,
        name: type.name,
        description: type.description,
        photos: type.photos,
        maxOccupancy: type.maxOccupancy,
        available: units.length,
        guestPicksUnit: type.guestPicksUnit,
        ...(type.guestPicksUnit
          ? { units: units.map((u) => ({ roomId: u.roomId, name: u.name })) }
          : {}),
        plans: priced,
      });
    }
    return { checkIn, checkOut, adults, children, roomTypes };
  });
}
