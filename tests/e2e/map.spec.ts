import os from 'node:os';
import path from 'node:path';

import { expect, type Locator, type Page, test } from '@playwright/test';
import pg from 'pg';

import { e2eOwnerUrl } from './support/db-urls';
import { resetAuthRateLimits } from './support/rate-limits';
import {
  addDays,
  seedBlock,
  seedReservation,
  seedOwner,
  seedRooms,
  shortDate,
  todayInSaoPaulo,
  type MapSeed,
} from './support/map-seed';

/**
 * Mapa de reservas. Hotel, dono, quartos, reservas e bloqueios são semeados direto no
 * banco (nada pela interface); só a sessão vem do login de verdade. Datas sempre relativas
 * ao "hoje" do hotel, para nunca caírem no passado.
 */
const SLUG = 'pousada-mapa-azul';
const OWNER = {
  name: 'Marina Coutinho',
  email: 'marina@mapaazul.com.br',
  password: 'senha-forte-123',
};
const STATE = path.join(os.tmpdir(), `phzm-e2e-map-${process.pid}.json`);

let db: pg.Client;
let tenantId: string;
let seed: MapSeed;
const today = todayInSaoPaulo();
const checkIn = addDays(today, 3);
const checkOut = addDays(today, 5);

test.describe.configure({ mode: 'serial' });
test.use({ storageState: STATE });

test.beforeAll(async ({ browser, baseURL }) => {
  db = new pg.Client(e2eOwnerUrl());
  await db.connect();
  await resetAuthRateLimits(db);
  ({ tenantId } = await seedOwner(db, { slug: SLUG, hotelName: 'Pousada Mapa Azul', ...OWNER }));

  // Sessão pelo login de verdade, guardada para todos os testes do arquivo.
  const ctx = await browser.newContext({ baseURL, storageState: undefined });
  const page = await ctx.newPage();
  await page.goto('/entrar');
  await page.getByLabel('E-mail').fill(OWNER.email);
  await page.getByLabel('Senha').fill(OWNER.password);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page).toHaveURL(new RegExp(`/${SLUG}$`));
  await ctx.storageState({ path: STATE });
  await ctx.close();
});

test.afterAll(async () => {
  await db?.end();
});

test.beforeEach(async () => {
  await resetAuthRateLimits(db);
  seed = await seedRooms(db, tenantId);
  await seedReservation(db, tenantId, {
    guest: 'Lúcia Andrade',
    code: 'LUC123',
    roomId: seed.rooms.r101,
    ratePlanId: seed.plans.standard,
    checkIn,
    checkOut,
    nightly: 25000,
  });
});

function bar(page: Page, name: RegExp): Locator {
  return page.getByRole('button', { name });
}

/** Arrasta com o mouse em passos (o dnd-kit só ativa depois de alguns pixels). */
async function dragTo(page: Page, from: Locator, to: { x: number; y: number }) {
  const box = (await from.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 8, y, { steps: 4 });
  await page.mouse.move(to.x, to.y, { steps: 12 });
  await page.mouse.up();
}

async function laneCenter(page: Page, room: string, xFrom: Locator) {
  const lane = (await page.locator(`[data-lane="${room}"]`).boundingBox())!;
  const b = (await xFrom.boundingBox())!;
  return { x: b.x + b.width / 2, y: lane.y + lane.height / 2 };
}

const LUCIA = /Lúcia Andrade/;
const IN_101 = /Lúcia Andrade.*Quarto 101/;
const IN_102 = /Lúcia Andrade.*Quarto 102/;

test.describe('desktop', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test('arrastar a barra para o 102 mostra a diferença e, confirmado, a barra muda', async ({
    page,
  }) => {
    await page.goto(`/${SLUG}/mapa`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Mapa');
    const lucia = bar(page, IN_101);
    await expect(lucia).toBeVisible();

    await dragTo(page, lucia, await laneCenter(page, '102', lucia));
    const dialog = page.getByRole('dialog', { name: 'Mover reserva' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText(/R\$\s500,00/)).toBeVisible();
    await expect(dialog.getByText(/R\$\s600,00/)).toBeVisible();
    await expect(dialog.getByText(/\+R\$\s100,00/)).toBeVisible();
    await dialog.getByRole('button', { name: 'Confirmar mudança' }).click();

    await expect(dialog).toBeHidden();
    await expect(bar(page, IN_102)).toBeVisible();
    await expect(bar(page, IN_101)).toHaveCount(0);
  });

  test('Esc durante o arrastar desiste: sem diálogo e a barra fica no 101', async ({ page }) => {
    await page.goto(`/${SLUG}/mapa`);
    const lucia = bar(page, IN_101);
    await expect(lucia).toBeVisible();
    const box = (await lucia.boundingBox())!;
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    const target = await laneCenter(page, '102', lucia);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 8, y, { steps: 4 });
    await page.mouse.move(target.x, target.y, { steps: 12 });
    await page.keyboard.press('Escape');
    await page.mouse.up();
    // `toHaveCount(0)` passaria antes de um diálogo (errado) abrir: espera o drop assentar.
    await page.waitForTimeout(500);
    await expect(page.getByRole('dialog', { name: 'Mover reserva' })).toHaveCount(0);
    await expect(bar(page, IN_101)).toBeVisible();
  });

  test('soltar a barra fora de qualquer quarto desiste: sem diálogo', async ({ page }) => {
    await page.goto(`/${SLUG}/mapa`);
    const lucia = bar(page, IN_101);
    await expect(lucia).toBeVisible();
    const heading = (await page.getByRole('heading', { level: 1 }).boundingBox())!;
    const b = (await lucia.boundingBox())!;
    await dragTo(page, lucia, { x: b.x + b.width / 2 + 120, y: heading.y + heading.height / 2 });
    // `toHaveCount(0)` passaria antes de um diálogo (errado) abrir: espera o drop assentar.
    await page.waitForTimeout(500);
    await expect(page.getByRole('dialog', { name: 'Mover reserva' })).toHaveCount(0);
    await expect(bar(page, IN_101)).toBeVisible();
  });

  test('um clique simples numa faixa vazia não abre "Nova reserva"', async ({ page }) => {
    await page.goto(`/${SLUG}/mapa`);
    const lucia = bar(page, IN_101);
    await expect(lucia).toBeVisible();
    const spot = await laneCenter(page, '102', lucia);
    await page.mouse.click(spot.x, spot.y);
    // Dá tempo a uma navegação que (não) aconteceria.
    await page.waitForTimeout(500);
    expect(new URL(page.url()).pathname).toBe(`/${SLUG}/mapa`);
  });

  test('arrastar por dias vazios abre "Nova reserva" com quarto e datas', async ({ page }) => {
    await page.goto(`/${SLUG}/mapa`);
    const lucia = bar(page, IN_101);
    await expect(lucia).toBeVisible();
    const spot = await laneCenter(page, '102', lucia);
    const lane = (await page.locator('[data-lane="102"]').boundingBox())!;
    const dayWidth = lane.width / 14;
    await page.mouse.move(spot.x, spot.y);
    await page.mouse.down();
    await page.mouse.move(spot.x + 2 * dayWidth, spot.y, { steps: 8 });
    await page.mouse.up();
    await page.waitForURL(/\/reservas\/nova\?/);
    const url = new URL(page.url());
    expect(url.searchParams.get('quarto')).toBe(seed.rooms.r102);
    expect(url.searchParams.get('de')! < url.searchParams.get('ate')!).toBe(true);
  });

  test('faixa vazia no 102 → nova reserva → ficha → pago em dinheiro → barra "paga" no mapa', async ({
    page,
  }) => {
    await page.goto(`/${SLUG}/mapa`);
    // Com o loading.tsx a página vem por streaming: medir só depois de a grade aparecer.
    await expect(bar(page, IN_101)).toBeVisible();
    const spot = await laneCenter(page, '102', bar(page, IN_101));
    const dayWidth = (await page.locator('[data-lane="102"]').boundingBox())!.width / 14;
    await page.mouse.move(spot.x, spot.y);
    await page.mouse.down();
    await page.mouse.move(spot.x + 2 * dayWidth, spot.y, { steps: 8 });
    await page.mouse.up();
    await page.waitForURL(/\/reservas\/nova\?/);
    const url = new URL(page.url());
    const de = url.searchParams.get('de')!;
    const ate = url.searchParams.get('ate')!;
    const nights = Math.round((Date.parse(ate) - Date.parse(de)) / 86_400_000);
    const total = new RegExp(`R\\$\\s${nights * 300},00`);

    // Formulário já preenchido com o quarto e as datas do arrasto.
    const form = page.getByRole('form', { name: 'Nova reserva' });
    await expect(form.getByLabel('Tipo de quarto')).toHaveValue(/.+/);
    await expect(form.getByLabel('Quarto', { exact: true })).toHaveValue(seed.rooms.r102);
    await expect(form.getByLabel('Entrada')).toHaveValue(de);
    await expect(form.getByLabel('Saída')).toHaveValue(ate);
    await form.getByLabel('Nome do hóspede').fill('Rafael Teixeira');
    await form.getByLabel('WhatsApp (opcional)').fill('(11) 98765-4321');
    await expect(form.locator('[data-field="total"]')).toHaveText(total);
    await form.getByRole('button', { name: 'Criar reserva' }).click();

    await page.waitForURL(new RegExp(`/${SLUG}/reservas/[A-Z0-9]{6}$`));
    const code = page.url().split('/').at(-1)!;
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(`Reserva ${code}`);
    await expect(page.locator('[data-field="balance"]')).toHaveText(total);

    await page.getByRole('button', { name: 'Registrar pagamento' }).click();
    const dialog = page.getByRole('dialog', { name: 'Registrar pagamento' });
    await dialog.getByLabel('Forma de pagamento').selectOption({ label: 'Dinheiro' });
    await expect(dialog.getByLabel('Valor')).toHaveValue(`${nights * 300},00`);
    await dialog.getByRole('button', { name: 'Registrar', exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(page.locator('[data-field="balance"]')).toHaveText(/R\$\s0,00/);
    await expect(page.getByRole('region', { name: 'Pagamentos' })).toContainText('Dinheiro');

    await page.goto(`/${SLUG}/mapa`);
    const paid = bar(page, /Rafael Teixeira.*Quarto 102.*pago/);
    await expect(paid).toBeVisible();
    // Saldo em aberto desenha a borda tracejada; paga, a borda é contínua.
    expect(await paid.evaluate((el) => getComputedStyle(el).borderStyle)).toBe('solid');
  });

  test('arrastar sobre outra ocupação é recusado e a barra fica onde estava', async ({ page }) => {
    await seedReservation(db, tenantId, {
      guest: 'Caio Ferraz',
      code: 'CAI456',
      roomId: seed.rooms.r102,
      ratePlanId: seed.plans.superior,
      checkIn,
      checkOut,
      nightly: 30000,
    });
    await page.goto(`/${SLUG}/mapa`);
    const lucia = bar(page, IN_101);
    // Com o loading.tsx a página vem por streaming: medir só depois de a grade aparecer.
    await expect(lucia).toBeVisible();
    await dragTo(page, lucia, await laneCenter(page, '102', lucia));

    const dialog = page.getByRole('dialog', { name: 'Mover reserva' });
    await expect(dialog.getByText('Esse quarto já está ocupado nessas datas')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Confirmar mudança' })).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(bar(page, IN_101)).toBeVisible();
  });

  test('quarto ocupado entre a prévia e a confirmação: mensagem, barra volta e mapa recarrega', async ({
    page,
  }) => {
    await page.goto(`/${SLUG}/mapa`);
    const lucia = bar(page, IN_101);
    // Com o loading.tsx a página vem por streaming: medir só depois de a grade aparecer.
    await expect(lucia).toBeVisible();
    await dragTo(page, lucia, await laneCenter(page, '102', lucia));
    const dialog = page.getByRole('dialog', { name: 'Mover reserva' });
    await expect(dialog.getByText(/\+R\$\s100,00/)).toBeVisible();

    // Alguém bloqueia o 102 enquanto o diálogo está aberto.
    await seedBlock(db, tenantId, {
      roomId: seed.rooms.r102,
      startDate: checkIn,
      endDate: checkOut,
    });
    await dialog.getByRole('button', { name: 'Confirmar mudança' }).click();
    await expect(dialog.getByText('Esse quarto já está ocupado nessas datas')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(bar(page, IN_101)).toBeVisible();
    await expect(bar(page, /Bloqueio.*Quarto 102/)).toBeVisible();
  });

  test('criar um bloqueio no 101 o mostra hachurado; depois ele sai', async ({ page }) => {
    await page.goto(`/${SLUG}/mapa`);
    await page.getByRole('button', { name: 'Bloquear quarto' }).click();
    const dialog = page.getByRole('dialog', { name: 'Bloquear quarto' });
    await dialog.getByLabel('Quarto').selectOption({ label: '101' });
    await dialog.getByLabel('Início').fill(addDays(today, 7));
    await dialog.getByLabel('Fim').fill(addDays(today, 9));
    await dialog.getByLabel('Motivo (opcional)').fill('Pintura');
    await dialog.getByRole('button', { name: 'Bloquear', exact: true }).click();
    await expect(dialog).toBeHidden();

    const block = bar(page, /Bloqueio.*Quarto 101/);
    await expect(block).toBeVisible();
    await expect(block).toHaveAttribute('data-kind', 'block');
    const background = await block.evaluate((el) => getComputedStyle(el).backgroundImage);
    expect(background).toContain('repeating-linear-gradient');

    await block.click();
    const details = page.getByRole('dialog', { name: /Bloqueio/ });
    await details.getByRole('button', { name: 'Remover bloqueio' }).click();
    await expect(bar(page, /Bloqueio.*Quarto 101/)).toHaveCount(0);
  });

  test('bloqueio de calendário externo não oferece remoção', async ({ page }) => {
    await seedBlock(db, tenantId, {
      roomId: seed.rooms.r102,
      startDate: addDays(today, 1),
      endDate: addDays(today, 2),
      kind: 'EXTERNAL',
    });
    await page.goto(`/${SLUG}/mapa`);
    await bar(page, /Calendário externo.*Quarto 102/).click();
    const details = page.getByRole('dialog', { name: /Calendário externo/ });
    await expect(details).toBeVisible();
    await expect(details.getByRole('button', { name: 'Remover bloqueio' })).toHaveCount(0);
  });

  test('pelo teclado: "Mover" abre o diálogo com quarto e datas editáveis', async ({ page }) => {
    await page.goto(`/${SLUG}/mapa`);
    const lucia = bar(page, IN_101);
    await expect(lucia).toBeVisible();
    await lucia.focus();
    await page.keyboard.press('Enter');
    const details = page.getByRole('dialog', { name: LUCIA });
    await details.getByRole('button', { name: 'Mover' }).focus();
    await page.keyboard.press('Enter');

    const dialog = page.getByRole('dialog', { name: 'Mover reserva' });
    await dialog.getByLabel('Quarto').selectOption({ label: '102' });
    await dialog.getByLabel('Entrada').fill(addDays(checkIn, 1));
    await dialog.getByLabel('Saída').fill(addDays(checkOut, 1));
    await expect(dialog.getByText(/\+R\$\s100,00/)).toBeVisible();
    await dialog.getByRole('button', { name: 'Confirmar mudança' }).focus();
    await page.keyboard.press('Enter');

    await expect(dialog).toBeHidden();
    const moved = bar(page, IN_102);
    await expect(moved).toHaveAccessibleName(
      new RegExp(`${shortDate(addDays(checkIn, 1))} a ${shortDate(addDays(checkOut, 1))}`),
    );
  });

  test('cancelar pede confirmação, aceita motivo e tira a reserva do mapa', async ({ page }) => {
    await page.goto(`/${SLUG}/mapa`);
    await bar(page, IN_101).click();
    await page
      .getByRole('dialog', { name: LUCIA })
      .getByRole('button', { name: 'Cancelar reserva' })
      .click();
    const confirm = page.getByRole('dialog', { name: 'Cancelar reserva' });
    await confirm.getByLabel('Motivo (opcional)').fill('Hóspede desistiu');
    await confirm.getByRole('button', { name: 'Confirmar cancelamento' }).click();
    await expect(bar(page, LUCIA)).toHaveCount(0);
  });

  test('reserva paga: o mapa não estorna às cegas, mostra o valor e leva para a ficha', async ({
    page,
  }) => {
    await db.query(
      `insert into payment (id, tenant_id, reservation_id, kind, method, amount, status)
       select gen_random_uuid(), tenant_id, id, 'DEPOSIT', 'CASH', 10000, 'APPROVED'
         from reservation where tenant_id = $1 and code = 'LUC123'`,
      [tenantId],
    );
    await page.goto(`/${SLUG}/mapa`);
    await bar(page, IN_101).click();
    await page
      .getByRole('dialog', { name: LUCIA })
      .getByRole('button', { name: 'Cancelar reserva' })
      .click();
    const confirm = page.getByRole('dialog', { name: 'Cancelar reserva' });
    await confirm.getByRole('button', { name: 'Confirmar cancelamento' }).click();
    await expect(confirm.getByRole('alert')).toContainText(
      /O reembolso desta reserva é de R\$\s100,00\. Confira o valor na ficha/,
    );
    // Nada mudou: a reserva continua confirmada e sem estorno.
    const { rows } = await db.query<{ status: string; refunds: number }>(
      `select r.status::text as status,
              (select count(*)::int from payment p
                where p.reservation_id = r.id and p.kind = 'REFUND') as refunds
         from reservation r where r.tenant_id = $1 and r.code = 'LUC123'`,
      [tenantId],
    );
    expect(rows[0]).toEqual({ status: 'CONFIRMED', refunds: 0 });
    await confirm.getByRole('link', { name: 'Abrir ficha para cancelar' }).click();
    await page.waitForURL(new RegExp(`/${SLUG}/reservas/LUC123$`));
  });
});

test.describe('celular', () => {
  test.use({ viewport: { width: 390, height: 844 } });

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

  test('a lista do dia mostra a chegada com "Mover", que muda de quarto pela folha', async ({
    page,
  }) => {
    await page.goto(`/${SLUG}/mapa?de=${checkIn}`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Mapa');
    const arrivals = page.getByRole('region', { name: 'Chegadas' });
    const item = arrivals.getByRole('listitem').filter({ hasText: 'Lúcia Andrade' });
    await expect(item).toBeVisible();
    await expect(item).toContainText('Quarto 101');
    await expectMobileFriendly(page);

    await item.getByRole('button', { name: 'Mover' }).click();
    const sheet = page.getByRole('dialog', { name: 'Mover reserva' });
    await sheet.getByLabel('Quarto').selectOption({ label: '102' });
    await expect(sheet.getByText(/\+R\$\s100,00/)).toBeVisible();
    await sheet.getByRole('button', { name: 'Confirmar mudança' }).click();
    await expect(sheet).toBeHidden();
    await expect(
      page.getByRole('region', { name: 'Chegadas' }).getByRole('listitem').filter({
        hasText: 'Lúcia Andrade',
      }),
    ).toContainText('Quarto 102');
  });

  test('por quarto, e "Bloquear" abre uma folha', async ({ page }) => {
    await page.goto(`/${SLUG}/mapa`);
    await page.getByRole('tab', { name: 'Por quarto' }).click();
    const room = page.getByRole('region', { name: 'Quarto 101' });
    await expect(room.getByText('Lúcia Andrade', { exact: true })).toBeVisible();
    await expectMobileFriendly(page);

    await page.getByRole('button', { name: 'Bloquear quarto' }).click();
    const sheet = page.getByRole('dialog', { name: 'Bloquear quarto' });
    await sheet.getByLabel('Quarto').selectOption({ label: '102' });
    await sheet.getByLabel('Início').fill(addDays(today, 1));
    await sheet.getByLabel('Fim').fill(addDays(today, 2));
    await sheet.getByRole('button', { name: 'Bloquear', exact: true }).click();
    await expect(sheet).toBeHidden();
    await expect(page.getByRole('region', { name: 'Quarto 102' })).toContainText('Manutenção');
  });
});
