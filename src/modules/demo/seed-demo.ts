import { addDays, todayIn, type LocalDate } from '@/lib/dates';
import { createRoom, createRoomType } from '@/modules/inventory/inventory';
import { addHoliday, createPriceRule, listRatePlans } from '@/modules/rates/rates';
import { reservationBalance } from '@/modules/reservations/balance';
import { createBlock } from '@/modules/reservations/blocks';
import { createDeskReservation } from '@/modules/reservations/desk';
import { recordDeskPayment } from '@/modules/reservations/payments';
import { updateTenantSettings } from '@/modules/settings/settings';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { db } from '@/server/db/client';
import { withTenant } from '@/server/db/tenant';

export const DEMO_SLUG = 'pousada-demo';
export const DEMO_EMAIL = 'demo@phzm.local';
const DEMO_TIMEZONE = 'America/Sao_Paulo';

export interface SeedDemoOptions {
  password: string;
  slug?: string;
  email?: string;
  /** Nome do hotel (padrão "Pousada Demo") e do dono (padrão "Dona da Pousada"). */
  hotelName?: string;
  ownerName?: string;
  /** Instante de referência: "hoje" é calculado no fuso do hotel. */
  now?: Date;
  log?: (message: string) => void;
}

export interface SeedDemoResult {
  created: boolean;
  slug: string;
  email: string;
}

/** Login real (como o navegador): devolve os Headers com o cookie de sessão. */
export async function signIn(email: string, password: string): Promise<Headers> {
  const response = await getAuth().api.signInEmail({
    body: { email, password },
    asResponse: true,
  });
  const cookie = response.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');
  if (!cookie) throw new Error('Login do seed sem cookie de sessão.');
  return new Headers({ cookie });
}

/**
 * Cria o hotel de demonstração usando só os serviços públicos (nada de SQL cru). Idempotente
 * pelo slug: se o hotel já existe, não cria nada. As datas são relativas a "hoje" no fuso do
 * hotel, então o mapa fica populado em qualquer dia em que o seed rode.
 */
export async function seedDemo(options: SeedDemoOptions): Promise<SeedDemoResult> {
  const slug = options.slug ?? DEMO_SLUG;
  const email = options.email ?? DEMO_EMAIL;
  const log = options.log ?? (() => {});

  const existing = await db.organization.findUnique({ where: { slug }, select: { id: true } });
  if (existing) {
    log(`O hotel "${slug}" já existe; nada foi criado.`);
    return { created: false, slug, email };
  }

  const { tenantId } = await registerHotel({
    acceptTerms: true,
    ownerName: options.ownerName ?? 'Dona da Pousada',
    email,
    password: options.password,
    hotelName: options.hotelName ?? 'Pousada Demo',
    slug,
  });
  const headers = await signIn(email, options.password);
  const today: LocalDate = todayIn(DEMO_TIMEZONE, options.now ?? new Date());
  const day = (n: number): LocalDate => addDays(today, n);

  // A demo já aceita reservas pelo site, com uma chave Pix fictícia.
  await updateTenantSettings(headers, slug, {
    publicBookingEnabled: true,
    pixKey: 'pix@pousada-demo.local',
    pixKeyType: 'EMAIL',
    pixHolderName: 'Pousada Demo Ltda',
  });

  const standard = await createRoomType(headers, slug, {
    name: 'Standard',
    description: 'Quarto aconchegante com ar-condicionado e frigobar.',
    baseOccupancy: 2,
    maxOccupancy: 3,
    basePrice: 28000,
    extraAdultPrice: 6000,
    extraChildPrice: 3000,
  });
  const suite = await createRoomType(headers, slug, {
    name: 'Suíte Vista Mar',
    description: 'Suíte ampla com varanda e vista para o mar.',
    baseOccupancy: 2,
    maxOccupancy: 4,
    basePrice: 45000,
    extraAdultPrice: 9000,
    extraChildPrice: 4500,
  });

  const rooms = new Map<string, string>();
  const layout = [
    { type: standard.id, names: ['101', '102', '103'], floor: '1' },
    { type: suite.id, names: ['201', '202', '203'], floor: '2' },
  ];
  let sortOrder = 0;
  for (const group of layout) {
    for (const name of group.names) {
      const room = await createRoom(headers, slug, {
        roomTypeId: group.type,
        name,
        floor: group.floor,
        sortOrder: sortOrder++,
      });
      rooms.set(name, room.id);
    }
  }
  const room = (name: string): string => {
    const id = rooms.get(name);
    if (!id) throw new Error(`Quarto ${name} não criado.`);
    return id;
  };

  // O "Tarifa padrão" nasce com o tipo de quarto; é ele que as reservas usam.
  const plans = new Map<string, string>();
  for (const type of [standard, suite]) {
    const [plan] = await listRatePlans(headers, slug, type.id);
    if (!plan) throw new Error('Plano padrão não encontrado.');
    plans.set(type.id, plan.id);
  }
  const planOf = (typeId: string): string => {
    const id = plans.get(typeId);
    if (!id) throw new Error('Plano padrão não encontrado.');
    return id;
  };

  for (const type of [standard, suite]) {
    await createPriceRule(headers, slug, {
      roomTypeId: type.id,
      kind: 'WEEKEND',
      name: 'Fim de semana',
      pctAdjust: 15,
    });
    await createPriceRule(headers, slug, {
      roomTypeId: type.id,
      kind: 'SEASON',
      name: 'Alta temporada',
      startDate: day(0),
      endDate: day(120),
      pctAdjust: 25,
      minStay: 2,
    });
  }
  await addHoliday(headers, slug, { date: day(20), name: 'Aniversário da cidade' });

  const book = (
    guest: string,
    phone: string | undefined,
    stays: { room: string; type: string; from: number; to: number; adults: number }[],
  ) =>
    createDeskReservation(headers, slug, {
      guest: { name: guest, phone },
      stays: stays.map((s) => ({
        roomId: room(s.room),
        ratePlanId: planOf(s.type),
        checkIn: day(s.from),
        checkOut: day(s.to),
        adults: s.adults,
      })),
    });

  // 1. Hospedada agora, atravessando hoje.
  await book('Carlos Mendes', '+5511987654321', [
    { room: '101', type: standard.id, from: -2, to: 2, adults: 2 },
  ]);
  // 2. Chegada amanhã.
  await book('Fernanda Lima', '+5521998765432', [
    { room: '201', type: suite.id, from: 1, to: 4, adults: 2 },
  ]);
  // 3. Grupo de dois quartos.
  await book('Família Oliveira', '+5531991234567', [
    { room: '102', type: standard.id, from: 3, to: 6, adults: 2 },
    { room: '202', type: suite.id, from: 3, to: 6, adults: 3 },
  ]);
  // 4. Sinal parcial em dinheiro.
  const partial = await book('Rafael Costa', undefined, [
    { room: '103', type: standard.id, from: 5, to: 8, adults: 2 },
  ]);
  const partialBalance = await withTenant(tenantId, (tx) =>
    reservationBalance(tx, tenantId, partial.reservationId),
  );
  await recordDeskPayment(headers, slug, {
    reservationId: partial.reservationId,
    method: 'CASH',
    kind: 'DEPOSIT',
    amount: Math.floor((partialBalance.total * 3) / 10),
  });
  // 5. Totalmente paga (sinal no PIX e o resto no cartão do balcão).
  const paid = await book('Beatriz Nunes', '+5541992345678', [
    { room: '203', type: suite.id, from: 7, to: 9, adults: 2 },
  ]);
  const paidBalance = await withTenant(tenantId, (tx) =>
    reservationBalance(tx, tenantId, paid.reservationId),
  );
  const half = Math.floor(paidBalance.total / 2);
  await recordDeskPayment(headers, slug, {
    reservationId: paid.reservationId,
    method: 'PIX_MANUAL',
    kind: 'DEPOSIT',
    amount: half,
  });
  await recordDeskPayment(headers, slug, {
    reservationId: paid.reservationId,
    method: 'CARD_DESK',
    kind: 'BALANCE',
    amount: paidBalance.total - half,
  });

  // Manutenção no quarto 103, antes da reserva dele.
  await createBlock(headers, slug, {
    roomId: room('103'),
    startDate: day(0),
    endDate: day(3),
    reason: 'Manutenção do ar-condicionado',
  });

  log(`Hotel "${slug}" criado com 2 tipos, 6 quartos, 5 reservas e 1 bloqueio.`);
  return { created: true, slug, email };
}
