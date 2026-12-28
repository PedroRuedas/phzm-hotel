/**
 * Reserva feita pelo hóspede na página pública do hotel (canal DIRECT), sem sessão. Nasce
 * `PENDING`, segurando os quartos por `siteHoldMinutes` até a recepção conferir o Pix do
 * sinal (`reservations/deposit.ts`); o job de expiração libera se o prazo vencer.
 *
 * O cliente nunca manda preço: o schema não tem campo de valor (chaves extras são
 * descartadas) e o servidor recalcula tudo pelo `quoteStay` no núcleo comum do balcão
 * (`createReservationCore`), na mesma transação tudo ou nada.
 */
import { randomBytes } from 'node:crypto';

import { z, ZodError } from 'zod';

import { isValidCpf, normalizeCpf } from '@/modules/payments/cpf';
import type { MpClient } from '@/modules/payments/mp/client';
import { ensurePixForReservation } from '@/modules/payments/pix';
import { generateReservationCode } from '@/modules/reservations/code';
import {
  type CoreStay,
  createReservationCore,
  withReservationCode,
} from '@/modules/reservations/desk';
import { MAX_PUBLIC_STAYS } from '@/modules/reservations/limits';
import { RoomUnavailableError, findAvailableRooms } from '@/modules/reservations/occupancy';
import { lockRooms } from '@/modules/reservations/room-lock';
import { quoteStay } from '@/modules/rates/quote';
import { getPricingContext } from '@/modules/rates/rates';
import {
  MinStayError,
  checkOutAfterCheckIn,
  localDate,
  notTooLong,
} from '@/modules/reservations/shared';
import { depositFor } from '@/modules/settings/deposit';
import { getSettings } from '@/modules/settings/settings';
import { withTenant, type TenantTx } from '@/server/db/tenant';
import { RateLimitedError } from '@/server/security/rate-limit';
import { sealSecret } from '@/server/security/secrets';

import { CONSENT_VERSION } from './consent';
import { assertNotPast, enforceLimit, requirePublicHotel } from './public-search';

const HOUR = 3600;
const CREATE_LIMIT_PER_IP = 5;
const CREATE_LIMIT_PER_HOTEL = 30;
const MINUTE_MS = 60_000;

/** Plano que não está à venda no site: interno, desativado, de outro tipo ou inexistente. */
export class PublicPlanError extends Error {
  readonly code = 'PUBLIC_PLAN' as const;
  constructor(readonly ratePlanId: string) {
    super('Essa tarifa não está disponível. Atualize a página e escolha de novo.');
    this.name = 'PublicPlanError';
  }
}

const itemInput = z
  .object({
    roomTypeId: z.uuid(),
    ratePlanId: z.uuid(),
    /** Só vale nos tipos em que o hóspede escolhe a unidade (`guestPicksUnit`). */
    roomId: z.uuid().optional(),
    checkIn: localDate,
    checkOut: localDate,
    adults: z.number().int().min(1).max(20),
    children: z.number().int().min(0).max(20).default(0),
  })
  .refine(...checkOutAfterCheckIn)
  .refine(...notTooLong);

// `z.object` descarta chaves desconhecidas: `total`, `price` etc. vindos do cliente somem
// aqui, antes de qualquer consulta.
const publicInput = z.object({
  guest: z.object({
    name: z.string().trim().min(1).max(120),
    phone: z
      .string()
      .trim()
      .regex(/^\+[1-9]\d{7,14}$/, { message: 'Telefone no formato internacional (+5511…).' }),
    email: z.string().trim().pipe(z.email().max(254)),
    /**
     * Pagador do Pix do Mercado Pago: obrigatório quando o hotel recebe pelo MP, ignorado
     * (nem validado, nem guardado) nos outros. Aceita com ou sem máscara.
     */
    cpf: z.string().max(20).optional(),
  }),
  items: z.array(itemInput).min(1).max(MAX_PUBLIC_STAYS),
  consent: z.literal(true, { message: 'Aceite a política de reserva e de privacidade.' }),
  /** Caixa opcional, desmarcada: "Quero receber avisos desta reserva pelo WhatsApp." */
  whatsappOptIn: z.boolean().default(false),
});

export type PublicReservationInput = z.input<typeof publicInput>;
type ParsedInput = z.output<typeof publicInput>;

export const CPF_INVALID = 'CPF inválido. Confira os 11 números.';
export const CPF_REQUIRED = 'Informe o CPF de quem vai pagar o Pix.';

/** Recusa de dado do hóspede no mesmo formato do Zod (as actions já sabem mostrar). */
export function fieldError(path: string[], message: string): ZodError {
  return new ZodError([{ code: 'custom', path, message, input: undefined }]);
}

export interface PublicReservationDeps {
  now?: () => Date;
  /** Mercado Pago (testes); padrão: o cliente do processo. */
  mp?: MpClient;
  /** Token da página da reserva; padrão: 32 bytes aleatórios em base64url (43 caracteres). */
  generateToken?: () => string;
  generateCode?: () => string;
}

export function generatePublicToken(): string {
  return randomBytes(32).toString('base64url');
}

/** Confere os planos: ativos, `publicVisible` e do tipo pedido. */
async function assertPublicPlans(tx: TenantTx, tenantId: string, input: ParsedInput) {
  const plans = await tx.ratePlan.findMany({
    where: { tenantId, id: { in: input.items.map((i) => i.ratePlanId) } },
    select: { id: true, roomTypeId: true, active: true, publicVisible: true },
  });
  const byId = new Map(plans.map((p) => [p.id, p]));
  for (const item of input.items) {
    const plan = byId.get(item.ratePlanId);
    if (!plan || !plan.active || !plan.publicVisible || plan.roomTypeId !== item.roomTypeId) {
      throw new PublicPlanError(item.ratePlanId);
    }
  }
}

/**
 * Leitura barata antes da transação: o que um cliente com UUIDs inventados erraria (plano,
 * tipo, unidade, data) e a estadia mínima. Lança os mesmos erros da transação, que continua
 * sendo a fonte da verdade. Não escreve nada nem trava quartos.
 */
async function prevalidate(tenantId: string, input: ParsedInput, at: Date) {
  await withTenant(tenantId, async (tx) => {
    await assertNotPast(
      tx,
      tenantId,
      input.items.map((i) => i.checkIn),
      at,
    );
    await assertPublicPlans(tx, tenantId, input);
    const typeIds = [...new Set(input.items.map((i) => i.roomTypeId))];
    const types = await tx.roomType.findMany({
      where: { tenantId, id: { in: typeIds } },
      select: { id: true, guestPicksUnit: true },
    });
    const picks = new Map(types.map((t) => [t.id, t.guestPicksUnit]));
    const chosen = input.items.flatMap((i) => (i.roomId ? [i.roomId] : []));
    const rooms = await tx.room.findMany({
      where: { tenantId, id: { in: chosen } },
      select: { id: true, roomTypeId: true, active: true },
    });
    const byId = new Map(rooms.map((r) => [r.id, r]));
    for (const item of input.items) {
      if (!picks.has(item.roomTypeId)) throw new PublicPlanError(item.ratePlanId);
      // Só vale nos tipos em que o hóspede escolhe a unidade; nos outros o roomId é ignorado.
      if (!picks.get(item.roomTypeId) || !item.roomId) continue;
      const r = byId.get(item.roomId);
      if (!r || !r.active || r.roomTypeId !== item.roomTypeId) {
        throw new RoomUnavailableError(item.roomId, item.checkIn, item.checkOut);
      }
    }
    // Estadia mínima e ocupação pelas regras atuais, o mesmo `quoteStay` do núcleo.
    for (const item of input.items) {
      const ctx = await getPricingContext(tx, {
        tenantId,
        roomTypeId: item.roomTypeId,
        ratePlanId: item.ratePlanId,
        checkIn: item.checkIn,
        checkOut: item.checkOut,
      });
      const quote = quoteStay({
        ...ctx,
        checkIn: item.checkIn,
        checkOut: item.checkOut,
        adults: item.adults,
        children: item.children,
      });
      if (quote.minStayViolated) throw new MinStayError(quote.minStay);
    }
  });
}

/**
 * Limite de 30 reservas do site por hotel por hora, cobrado só do que deu certo: conta as
 * reservas `DIRECT` gravadas na última hora, dentro da transação de criação (depois de
 * `lockRooms`). Pedido recusado (estadia mínima, lotado, plano inválido) não grava reserva e
 * por isso não gasta o limite: ninguém tranca o site do hotel com pedidos que falham.
 * `consent_at` é o instante da criação no relógio injetado (toda reserva do site tem).
 */
async function assertHotelCap(tx: TenantTx, tenantId: string, at: Date) {
  const since = new Date(at.getTime() - HOUR * 1000);
  const rows = await tx.$queryRaw<{ n: number; oldest: Date | null }[]>`
    select count(*)::int as n, min(consent_at) as oldest from reservation
     where tenant_id = ${tenantId}::uuid and channel = 'DIRECT'
       and consent_at > ${since}::timestamptz and consent_at <= ${at}::timestamptz`;
  const { n, oldest } = rows[0] ?? { n: 0, oldest: null };
  if (n < CREATE_LIMIT_PER_HOTEL) return;
  const opensAt = (oldest ?? at).getTime() + HOUR * 1000;
  throw new RateLimitedError(Math.max(1, Math.ceil((opensAt - at.getTime()) / 1000)));
}

/**
 * Escolhe um quarto por item, sem repetir dentro do carrinho. Trava antes todos os quartos
 * ativos dos tipos pedidos (ordenados, como o balcão) e só então lê a disponibilidade: quem
 * chega depois espera e enxerga o que o primeiro gravou. A garantia final continua sendo
 * `occupy` + a EXCLUDE, dentro do núcleo.
 */
async function assignRooms(tx: TenantTx, tenantId: string, input: ParsedInput) {
  const typeIds = [...new Set(input.items.map((i) => i.roomTypeId))];
  const types = await tx.roomType.findMany({
    where: { tenantId, id: { in: typeIds } },
    select: { id: true, guestPicksUnit: true },
  });
  const picks = new Map(types.map((t) => [t.id, t.guestPicksUnit]));
  const candidates = await tx.room.findMany({
    where: { tenantId, roomTypeId: { in: typeIds }, active: true },
    select: { id: true },
  });
  await lockRooms(
    tx,
    candidates.map((r) => r.id),
  );

  const used = new Set<string>();
  const stays: CoreStay[] = [];
  for (const item of input.items) {
    const free = (
      await findAvailableRooms(tx, {
        tenantId,
        roomTypeId: item.roomTypeId,
        startDate: item.checkIn,
        endDate: item.checkOut,
      })
    ).filter((r) => !used.has(r.roomId));
    let roomId: string;
    if (picks.get(item.roomTypeId) && item.roomId) {
      // O hóspede escolheu esta unidade: tomada, recusa (não troca por outra).
      if (!free.some((r) => r.roomId === item.roomId)) {
        throw new RoomUnavailableError(item.roomId, item.checkIn, item.checkOut);
      }
      roomId = item.roomId;
    } else {
      const first = free[0];
      // Sem unidade livre no tipo: o id do tipo ocupa o lugar do quarto no erro.
      if (!first) throw new RoomUnavailableError(item.roomTypeId, item.checkIn, item.checkOut);
      roomId = first.roomId;
    }
    used.add(roomId);
    stays.push({
      roomId,
      ratePlanId: item.ratePlanId,
      checkIn: item.checkIn,
      checkOut: item.checkOut,
      adults: item.adults,
      children: item.children,
    });
  }
  return stays;
}

/**
 * Cria a reserva do site: `PENDING`, prazo de `siteHoldMinutes`, sinal pela política do
 * hotel, token público e consentimento (na reserva e no hóspede), audit `reservation.created`
 * sem ator e com `channel: 'DIRECT'`. Limites (`RateLimitedError`, nada gravado): 5 pedidos
 * por IP por hora, cobrados de quem passa no schema; e 30 reservas do site por hotel por hora,
 * contadas só entre as gravadas (`assertHotelCap`, dentro da transação). Hotel fora do site → `NotFoundError`; plano fora do
 * site → `PublicPlanError`; unidade tomada → `RoomUnavailableError`; e as recusas do núcleo
 * (`MinStayError`, `InvalidStayError`).
 */
export async function createPublicReservation(
  slug: string,
  rawInput: PublicReservationInput,
  ip: string,
  deps: PublicReservationDeps = {},
): Promise<{ token: string; code: string }> {
  // Erro de digitação (Zod) não gasta o limite do hóspede; o do IP vem antes de qualquer banco.
  const input = publicInput.parse(rawInput);
  await enforceLimit(`booking:create:ip:${ip}`, CREATE_LIMIT_PER_IP, HOUR);
  const { tenantId, paymentMode } = await requirePublicHotel(slug);
  // O CPF só vale no hotel do Mercado Pago: lá é obrigatório e válido; nos outros, some.
  let cpf: string | null = null;
  if (paymentMode === 'MP') {
    const raw = input.guest.cpf?.trim() ?? '';
    if (!raw) throw fieldError(['guest', 'cpf'], CPF_REQUIRED);
    if (!isValidCpf(raw)) throw fieldError(['guest', 'cpf'], CPF_INVALID);
    cpf = normalizeCpf(raw);
  }
  const guest = { name: input.guest.name, phone: input.guest.phone, email: input.guest.email };
  const now = deps.now ?? (() => new Date());
  // Leitura barata: recusa cedo o que a transação recusaria (plano, tipo, unidade, data,
  // estadia mínima). O limite do hotel não depende disso: só conta reservas gravadas.
  await prevalidate(tenantId, input, now());

  const nextToken = deps.generateToken ?? generatePublicToken;
  const nextCode = deps.generateCode ?? (() => generateReservationCode());

  const created = await withReservationCode(tenantId, nextCode, async (tx, code) => {
    const at = now();
    await assertNotPast(
      tx,
      tenantId,
      input.items.map((i) => i.checkIn),
      at,
    );
    await assertPublicPlans(tx, tenantId, input);
    const stays = await assignRooms(tx, tenantId, input);
    await assertHotelCap(tx, tenantId, at);
    const settings = await getSettings(tx, tenantId);
    const token = nextToken();
    const created = await createReservationCore(
      tx,
      tenantId,
      { guest, stays },
      {
        channel: 'DIRECT',
        status: 'PENDING',
        holdExpiresAt: new Date(at.getTime() + settings.siteHoldMinutes * MINUTE_MS),
        depositAmount: (total) =>
          depositFor(total, { type: settings.depositType, value: settings.depositValue }),
        code,
        publicToken: token,
        consent: { version: CONSENT_VERSION, at },
        ...(input.whatsappOptIn ? { whatsappOptIn: { source: 'CHECKOUT' as const, at } } : {}),
        actorUserId: null,
        now: at,
      },
    );
    if (cpf) {
      // O hóspede acabou de nascer no núcleo; o CPF vai cifrado (a reserva mais recente vale).
      await tx.guest.updateMany({
        where: { tenantId, reservations: { some: { id: created.reservationId } } },
        data: { cpfEnc: sealSecret(cpf) },
      });
    }
    return { token, code: created.code, reservationId: created.reservationId };
  });

  // Depois do commit, fora da transação: falha do Pix nunca desfaz a reserva. A página do
  // token mostra "Tentar de novo" (e a chave manual, se houver).
  if (cpf) {
    try {
      await ensurePixForReservation(
        tenantId,
        created.reservationId,
        { cpf, email: guest.email },
        { now: deps.now, mp: deps.mp },
      );
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'payments.pix_create_error',
          tenantId,
          message: error instanceof Error ? error.name : 'unknown',
        }),
      );
    }
  }
  return { token: created.token, code: created.code };
}
