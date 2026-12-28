import { randomUUID } from 'node:crypto';

import { expect, type Page, test } from '@playwright/test';
import pg from 'pg';

import { e2eOwnerUrl } from './support/db-urls';
import { addDays, resetHotel, seedOwner, todayInSaoPaulo } from './support/map-seed';

/**
 * Planta do Hotel Líder (slug com planta própria) → carrinho: "Escolher apartamento" põe
 * AQUELE apartamento (tipo e unidade) na reserva, e a estadia gravada fica nele. A busca
 * inicial usa as datas padrão do hotel.
 */
const SLUG = 'hotel-lider';
const OWNER = { name: 'Equipe Líder', email: 'equipe@hotellider.e2e', password: 'senha-forte-123' };

let db: pg.Client;
let tenantId: string;
const rooms = new Map<string, string>();
const today = todayInSaoPaulo();
const DAY = new Intl.DateTimeFormat('pt-BR', {
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  timeZone: 'UTC',
});
const stayDate = (date: string) => DAY.format(new Date(`${date}T00:00:00Z`));

test.describe.configure({ mode: 'serial' });

async function roomType(name: string, basePrice: number, numbers: [string, string][]) {
  const id = randomUUID();
  await db.query(
    `insert into room_type (id, tenant_id, name, base_occupancy, max_occupancy, base_price,
                            extra_adult_price, guest_picks_unit)
     values ($1, $2, $3, 1, 3, $4, 5000, true)`,
    [id, tenantId, name, basePrice],
  );
  await db.query(
    `insert into rate_plan (id, tenant_id, room_type_id, name, cancellation_policy)
     values ($1, $2, $3, 'Tarifa padrão', $4)`,
    [randomUUID(), tenantId, id, { kind: 'FLEXIBLE', freeUntilDays: 1, refundPctAfter: 0 }],
  );
  for (const [number, floor] of numbers) {
    const roomId = randomUUID();
    await db.query(
      `insert into room (id, tenant_id, room_type_id, name, floor) values ($1, $2, $3, $4, $5)`,
      [roomId, tenantId, id, number, floor],
    );
    rooms.set(number, roomId);
  }
}

test.beforeAll(async () => {
  db = new pg.Client(e2eOwnerUrl());
  await db.connect();
  ({ tenantId } = await seedOwner(db, { slug: SLUG, hotelName: 'Hotel Líder', ...OWNER }));
  await resetHotel(db, tenantId);
  await roomType('Apto Standard Simples', 18000, [
    ['02', '1'],
    ['04', '1'],
  ]);
  await roomType('Apto Luxo', 20000, [
    ['46', '0'],
    ['48', '0'],
  ]);
  await db.query(
    `insert into tenant_settings (tenant_id, public_booking_enabled, pix_key, pix_key_type,
                                  pix_holder_name, updated_at)
     values ($1, true, 'pix@hotellider.e2e', 'EMAIL', 'Hotel Líder Ltda', now())`,
    [tenantId],
  );
});

// Todas as specs reservam do mesmo IP (127.0.0.1) e o site aceita 5 reservas por IP por hora:
// cada teste começa com a cota de reservas zerada, senão a ordem das specs decide quem falha.
test.beforeEach(async () => {
  await db.query(`delete from rate_limit_hit where key like 'booking:create:ip:%'`);
});

test.afterAll(async () => {
  await db?.end();
});

async function openPlan(page: Page) {
  const map = page.getByRole('region', { name: 'Mapa dos apartamentos' });
  await map.getByRole('button', { name: 'Planta 2D' }).click();
  return map;
}

/** Sem rolagem lateral e todo alvo de toque do conteúdo com pelo menos 44px de altura. */
async function expectMobileFriendly(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, 'rolagem horizontal').toBeLessThanOrEqual(0);
  const targets = page.locator('main button:visible, main a:visible, main select:visible');
  const count = await targets.count();
  expect(count).toBeGreaterThan(0);
  for (let i = 0; i < count; i++) {
    const box = await targets.nth(i).boundingBox();
    expect(box!.height, `alvo ${i} com menos de 44px`).toBeGreaterThanOrEqual(44);
  }
}

test('desktop: a busca padrão e uma nova busca permitem escolher o Apto Luxo 48 da planta', async ({
  page,
}) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto(`/reservar/${SLUG}`);
  let map = await openPlan(page);

  const search = page.getByRole('search', { name: 'Buscar quartos' });
  await expect(search.getByLabel('Entrada')).toHaveValue(today);
  await expect(search.getByLabel('Saída')).toHaveValue(addDays(today, 1));
  await expect(page.getByRole('article', { name: 'Apto Luxo' })).toBeVisible();
  await map.getByRole('button', { name: /^Apartamento 48,/ }).click();
  await map.getByRole('button', { name: 'Escolher apartamento' }).click();
  const cart = page.getByRole('region', { name: 'Sua reserva' });
  await expect(cart).toContainText('Apto Luxo · 48');
  await cart.getByRole('button', { name: 'Remover Apto Luxo' }).click();
  await expect(cart).toContainText('Os quartos que você escolher aparecem aqui');

  const checkIn = addDays(today, 25);
  const checkOut = addDays(checkIn, 2);
  await search.getByLabel('Entrada').fill(checkIn);
  await search.getByLabel('Saída').fill(checkOut);
  await search.getByLabel('Adultos').selectOption('2');
  await search.getByRole('button', { name: 'Ver quartos' }).click();
  await expect(page.getByRole('article', { name: 'Apto Luxo' })).toBeVisible();
  // O mapa recarrega com as datas da busca (a URL muda) e continua na planta 2D.
  map = page.getByRole('region', { name: 'Mapa dos apartamentos' });
  await expect(map).toContainText(
    `Disponibilidade de ${stayDate(checkIn)} a ${stayDate(checkOut)}`,
  );

  const room48 = map.getByRole('button', { name: /^Apartamento 48,/ });
  await room48.click();
  await map.getByRole('button', { name: 'Escolher apartamento' }).click();
  await expect(cart).toContainText('Apto Luxo · 48');
  await expect(page.getByRole('heading', { name: 'Sua reserva' })).toBeFocused();
  await expect(room48).toHaveAttribute('aria-pressed', 'true');
  await expect(map.getByRole('status').filter({ hasText: 'está na sua reserva' })).toBeVisible();
  // Não entra duas vezes.
  await expect(map.getByRole('button', { name: 'Escolher apartamento' })).toHaveCount(0);
  await expect(cart.getByRole('listitem')).toHaveCount(1);

  const form = page.getByRole('form', { name: 'Seus dados' });
  await form.getByLabel('Nome completo').fill('Marta Reis');
  await form.getByLabel('WhatsApp').fill('(11) 98765-1234');
  await form.getByLabel('E-mail').fill('marta.reis@example.com');
  await form.getByRole('checkbox').check();
  await form.getByRole('button', { name: 'Reservar e pagar o sinal' }).click();
  await page.waitForURL(new RegExp(`/reservar/${SLUG}/r/[A-Za-z0-9_-]{43}$`));
  const code = (await page.getByTestId('reservation-code').innerText()).trim();

  const { rows } = await db.query<{ room_id: string; check_in: string }>(
    `select s.room_id, to_char(s.check_in, 'YYYY-MM-DD') as check_in
     from stay s join reservation r on r.id = s.reservation_id and r.tenant_id = s.tenant_id
     where r.tenant_id = $1 and r.code = $2`,
    [tenantId, code],
  );
  expect(rows).toEqual([{ room_id: rooms.get('48'), check_in: checkIn }]);
});

test('celular: o apartamento escolhido entra no carrinho e sai dele pela lixeira', async ({
  page,
}) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 390, height: 844 });
  const checkIn = addDays(today, 40);
  await page.goto(`/reservar/${SLUG}?de=${checkIn}&ate=${addDays(checkIn, 1)}&adultos=2`);
  await expect(page.getByRole('article', { name: 'Apto Standard Simples' })).toBeVisible();
  const map = await openPlan(page);
  await map.getByRole('combobox', { name: 'Andar' }).selectOption({ label: '1º Andar' });

  const room04 = map.getByRole('button', { name: /^Apartamento 04,/ });
  await room04.click();
  const sheet = page.getByRole('dialog', { name: 'Apartamento 04' });
  await sheet.getByRole('button', { name: 'Escolher apartamento' }).click();
  await expect(sheet).toHaveCount(0);
  const cart = page.getByRole('region', { name: 'Sua reserva' });
  await expect(cart).toContainText('Apto Standard Simples · 04');
  await expect(page.getByRole('heading', { name: 'Sua reserva' })).toBeFocused();
  await expect(room04).toHaveAttribute('aria-pressed', 'true');
  await expectMobileFriendly(page);

  await cart.getByRole('button', { name: 'Remover Apto Standard Simples' }).click();
  await expect(cart).toContainText('Os quartos que você escolher aparecem aqui');
  await expect(room04).toHaveAttribute('aria-pressed', 'false');
});
