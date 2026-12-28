import os from 'node:os';
import path from 'node:path';

import { expect, type Page, test } from '@playwright/test';
import pg from 'pg';

import { e2eOwnerUrl } from './support/db-urls';
import { resetAuthRateLimits } from './support/rate-limits';
import {
  addDays,
  seedReservation,
  seedOwner,
  seedRooms,
  todayInSaoPaulo,
  type MapSeed,
} from './support/map-seed';

/**
 * Nova reserva de balcão e ficha. Hotel, dono e quartos semeados no banco; só a sessão vem
 * do login de verdade. Datas relativas ao "hoje" do hotel. O caminho completo a partir do
 * mapa (arrastar → criar → pagar → barra paga) está no map.spec.
 */
const SLUG = 'pousada-reservas-mar';
const OWNER = {
  name: 'Helena Barros',
  email: 'helena@reservasmar.com.br',
  password: 'senha-forte-123',
};
const STATE = path.join(os.tmpdir(), `phzm-e2e-reservations-${process.pid}.json`);
/** Capturas de tela da verificação visual (fora do repositório). */
const SHOTS = process.env.E2E_SHOTS_DIR ?? os.tmpdir();

let db: pg.Client;
let tenantId: string;
let seed: MapSeed;
const today = todayInSaoPaulo();

test.describe.configure({ mode: 'serial' });
test.use({ storageState: STATE });

test.beforeAll(async ({ browser, baseURL }) => {
  db = new pg.Client(e2eOwnerUrl());
  await db.connect();
  await resetAuthRateLimits(db);
  ({ tenantId } = await seedOwner(db, {
    slug: SLUG,
    hotelName: 'Pousada Reservas do Mar',
    ...OWNER,
  }));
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
});

async function expectMobileFriendly(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, 'rolagem horizontal').toBeLessThanOrEqual(0);
  const targets = page.locator(
    'main button:visible, main a:visible, main select:visible, main input:visible',
  );
  const count = await targets.count();
  expect(count).toBeGreaterThan(0);
  for (let i = 0; i < count; i++) {
    const target = targets.nth(i);
    // Caixa de seleção: o alvo de toque é o rótulo inteiro que a envolve (CheckboxField).
    const isCheckbox = (await target.getAttribute('type')) === 'checkbox';
    const box = await (
      isCheckbox ? target.locator('xpath=ancestor::label[1]') : target
    ).boundingBox();
    expect(box!.height, `alvo ${i} com menos de 44px`).toBeGreaterThanOrEqual(44);
  }
}

test('estadia mínima: aviso ao vivo no campo e recusa ao criar, sem sair da tela', async ({
  page,
}) => {
  // Temporada no Superior (102) com mínimo de 3 noites.
  await db.query(
    `insert into price_rule (id, tenant_id, room_type_id, kind, name, start_date, end_date, pct_adjust, min_stay)
     select gen_random_uuid(), $1, room_type_id, 'SEASON', 'Alta', $2, $3, 0, 3
       from room where id = $4`,
    [tenantId, today, addDays(today, 60), seed.rooms.r102],
  );
  const de = addDays(today, 10);
  await page.goto(
    `/${SLUG}/reservas/nova?quarto=${seed.rooms.r102}&de=${de}&ate=${addDays(de, 2)}`,
  );
  const form = page.getByRole('form', { name: 'Nova reserva' });
  const saida = form.getByLabel('Saída');
  await expect(saida).toHaveAccessibleDescription(/Estadia mínima de 3 noites nessas datas/);

  await form.getByLabel('Nome do hóspede').fill('Otávio Reis');
  await form.getByRole('button', { name: 'Criar reserva' }).click();
  await expect(saida).toHaveAccessibleDescription(/Estadia mínima de 3 noites nessas datas/);
  expect(new URL(page.url()).pathname).toBe(`/${SLUG}/reservas/nova`);

  // Com 3 noites, passa: o preço aparece e a ficha abre.
  await saida.fill(addDays(de, 3));
  await expect(form.locator('[data-field="total"]')).toHaveText(/R\$\s900,00/);
  await form.getByRole('button', { name: 'Criar reserva' }).click();
  await page.waitForURL(new RegExp(`/${SLUG}/reservas/[A-Z0-9]{6}$`));
});

test('quarto já ocupado vindo do mapa: aviso no campo do quarto', async ({ page }) => {
  const de = addDays(today, 4);
  await seedReservation(db, tenantId, {
    guest: 'Lúcia Andrade',
    code: 'LUC123',
    roomId: seed.rooms.r101,
    ratePlanId: seed.plans.standard,
    checkIn: de,
    checkOut: addDays(de, 2),
    nightly: 25000,
  });
  await page.goto(
    `/${SLUG}/reservas/nova?quarto=${seed.rooms.r101}&de=${de}&ate=${addDays(de, 1)}`,
  );
  const quarto = page.getByRole('form', { name: 'Nova reserva' }).getByLabel('Quarto', {
    exact: true,
  });
  await expect(quarto).toHaveAccessibleDescription('Esse quarto já está ocupado nessas datas.');
  await expect(quarto.locator('option:checked')).toHaveText('101 (ocupado)');
});

test('ficha: nome de código desconhecido dá 404', async ({ page }) => {
  const response = await page.goto(`/${SLUG}/reservas/ZZZZZZ`);
  // O 404 sai como 404 mesmo com o skeleton da ficha (decidido no layout, acima do loading).
  expect(response?.status()).toBe(404);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Não encontramos esta página');
});

test('pela lista: busca por nome, abre a ficha e cancela com confirmação', async ({ page }) => {
  const de = addDays(today, 6);
  await seedReservation(db, tenantId, {
    guest: 'Lúcia Andrade',
    code: 'LUC123',
    roomId: seed.rooms.r101,
    ratePlanId: seed.plans.standard,
    checkIn: de,
    checkOut: addDays(de, 2),
    nightly: 25000,
  });
  await page.goto(`/${SLUG}/reservas`);
  await page.getByLabel('Buscar reserva').fill('lúcia');
  await page.getByRole('button', { name: 'Buscar' }).click();
  await page.getByRole('link', { name: /Lúcia Andrade/ }).click();
  await page.waitForURL(new RegExp(`/${SLUG}/reservas/LUC123$`));

  await expect(page.getByRole('region', { name: 'Estadia' })).toContainText(/R\$\s250,00/);
  await expect(page.getByText(/Flexível\. Cancelamento grátis até 1 dia antes/)).toBeVisible();

  await page.getByRole('button', { name: 'Cancelar reserva' }).click();
  const dialog = page.getByRole('dialog', { name: 'Cancelar reserva' });
  await dialog.getByLabel('Motivo (opcional)').fill('Hóspede desistiu');
  await dialog.getByRole('button', { name: 'Confirmar cancelamento' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText('Cancelada', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Registrar pagamento' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Cancelar reserva' })).toHaveCount(0);
});

test('aguardar sinal: nasce aguardando, aparece no filtro e a confirmação a deixa confirmada', async ({
  page,
}) => {
  const de = addDays(today, 30);
  await page.goto(
    `/${SLUG}/reservas/nova?quarto=${seed.rooms.r101}&de=${de}&ate=${addDays(de, 2)}`,
  );
  const form = page.getByRole('form', { name: 'Nova reserva' });
  await form.getByLabel('Nome do hóspede').fill('Sara Pimenta');
  await expect(form.locator('[data-field="total"]')).toHaveText(/R\$\s500,00/);
  await form.getByLabel('Aguardar sinal (segura o quarto por 24 horas)').check();
  await form.getByRole('button', { name: 'Criar reserva' }).click();
  await page.waitForURL(new RegExp(`/${SLUG}/reservas/[A-Z0-9]{6}$`));
  const code = new URL(page.url()).pathname.split('/').at(-1)!;

  const header = page.locator('main header');
  await expect(header.getByText('Aguardando sinal', { exact: true })).toBeVisible();
  await expect(page.getByText(/Aguardando o sinal de R\$\s150,00/)).toBeVisible();

  await page.goto(`/${SLUG}/reservas`);
  await page.getByRole('link', { name: 'Aguardando sinal', exact: true }).click();
  await expect(page).toHaveURL(/sinal=1/);
  await expect(page.getByRole('list', { name: 'Reservas' }).getByRole('link')).toHaveCount(1);
  await page.getByRole('link', { name: /Sara Pimenta/ }).click();
  await page.waitForURL(new RegExp(`/${SLUG}/reservas/${code}$`));

  await page.getByRole('button', { name: 'Confirmar recebimento do sinal' }).click();
  const dialog = page.getByRole('dialog', { name: 'Confirmar recebimento do sinal' });
  await expect(dialog.getByLabel('Forma de pagamento')).toHaveValue('PIX_MANUAL');
  await expect(dialog.getByLabel('Valor recebido')).toHaveValue('150,00');
  await dialog.getByRole('button', { name: 'Confirmar sinal' }).click();
  await expect(dialog).toBeHidden();
  await expect(header.getByText('Confirmada', { exact: true })).toBeVisible();
  await expect(page.locator('[data-field="balance"]')).toHaveText(/R\$\s350,00/);
  await expect(page.getByRole('button', { name: 'Confirmar recebimento do sinal' })).toHaveCount(0);
});

test('cancelar com reembolso: mostra o valor pela política, "pelo hotel" devolve tudo e grava o estorno', async ({
  page,
}) => {
  // Moderada (7 dias grátis, depois 50%), entrada em 3 dias, R$ 300,00 pagos: 50% hoje.
  const de = addDays(today, 3);
  const { reservationId } = await seedReservation(db, tenantId, {
    guest: 'Otávio Reis',
    code: 'EST456',
    roomId: seed.rooms.r102,
    ratePlanId: seed.plans.superior,
    checkIn: de,
    checkOut: addDays(de, 2),
    nightly: 25000,
  });
  await db.query('update reservation set policy_snapshot = $2 where id = $1', [
    reservationId,
    { kind: 'MODERATE', freeUntilDays: 7, refundPctAfter: 50 },
  ]);
  await db.query(
    `insert into payment (id, tenant_id, reservation_id, kind, method, amount, status)
     values (gen_random_uuid(), $1, $2, 'DEPOSIT', 'TRANSFER', 30000, 'APPROVED')`,
    [tenantId, reservationId],
  );
  await page.goto(`/${SLUG}/reservas/EST456`);
  await page.getByRole('button', { name: 'Cancelar reserva' }).click();
  const dialog = page.getByRole('dialog', { name: 'Cancelar reserva' });
  const refund = dialog.locator('[data-field="refund"]');
  await expect(refund).toHaveText(/R\$\s150,00\s*\(50%\)/);
  await expect(dialog.getByText(/Fora do prazo grátis: a política devolve 50%/)).toBeVisible();
  await expect(dialog.getByLabel('Forma do estorno')).toHaveValue('TRANSFER');

  await dialog.getByLabel('Cancelado pelo hotel').check();
  await expect(refund).toHaveText(/R\$\s300,00\s*\(100%\)/);
  await expect(dialog.getByText(/quem cancela é o hotel/)).toBeVisible();
  await dialog.getByLabel('Motivo (opcional)').fill('Vazamento no banheiro do quarto');
  await dialog.getByRole('button', { name: /Cancelar e estornar R\$\s300,00/ }).click();
  await expect(dialog).toBeHidden();

  const header = page.locator('main header');
  await expect(header.getByText('Cancelada', { exact: true })).toBeVisible();
  const payments = page.getByRole('region', { name: 'Pagamentos' });
  await expect(payments).toContainText('Transferência, estorno');
  await expect(payments).toContainText(/-R\$\s300,00/);
  await page.screenshot({
    path: path.join(SHOTS, 'v7-ficha-estornada.png'),
    fullPage: true,
  });
});

test('check-in no dia, barra "Hospedada" no mapa e check-out antecipado libera as noites seguintes', async ({
  page,
}) => {
  const { reservationId } = await seedReservation(db, tenantId, {
    guest: 'Gil Moraes',
    code: 'CHK234',
    roomId: seed.rooms.r101,
    ratePlanId: seed.plans.standard,
    // Chegada ontem (o hóspede veio tarde): o check-in ainda vale, e a saída hoje encurta.
    checkIn: addDays(today, -1),
    checkOut: addDays(today, 2),
    nightly: 25000,
  });
  await page.goto(`/${SLUG}/reservas/CHK234`);
  const header = page.locator('main header');
  await expect(header.getByText('Confirmada', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Fazer check-out' })).toHaveCount(0);

  await page.getByRole('button', { name: 'Fazer check-in' }).click();
  const checkInDialog = page.getByRole('dialog', { name: 'Fazer check-in' });
  await checkInDialog.getByRole('button', { name: 'Confirmar check-in' }).click();
  await expect(checkInDialog).toBeHidden();
  await expect(header.getByText('Hospedada', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Fazer check-in' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Cancelar reserva' })).toHaveCount(0);

  await page.goto(`/${SLUG}/mapa`);
  await expect(page.getByRole('button', { name: /Gil Moraes.*Hospedada/ })).toBeVisible();
  await page.screenshot({ path: path.join(SHOTS, 'v8-mapa-hospedada.png') });

  await page.goto(`/${SLUG}/reservas/CHK234`);
  await page.getByRole('button', { name: 'Fazer check-out' }).click();
  const outDialog = page.getByRole('dialog', { name: 'Fazer check-out' });
  await expect(outDialog.getByText(/Saída antecipada/)).toBeVisible();
  // Nada foi pago: o dono só sai liberando o saldo como pendência (cobrando as noites).
  await expect(outDialog.getByLabel('Cobrar as noites não usadas?')).toHaveValue('sim');
  await expect(outDialog.locator('[data-field="checkout-balance"]')).toHaveText(/R\$\s750,00/);
  await outDialog.getByLabel('Motivo da pendência').fill('Empresa paga na sexta');
  await page.screenshot({ path: path.join(SHOTS, 'v8-checkout-antecipado.png') });
  await outDialog.getByRole('button', { name: 'Confirmar check-out' }).click();
  await expect(outDialog).toBeHidden();
  await expect(
    page.getByText(
      /Check-out feito\. As noites seguintes ficaram livres.*pendência de R\$\s750,00/,
    ),
  ).toBeVisible();
  await expect(header.getByText('Encerrada', { exact: true })).toBeVisible();

  // A estadia termina hoje e o total não muda; as noites seguintes ficaram livres.
  const { rows } = await db.query<{ check_out: string; end_date: string; total: number }>(
    `select s.check_out::text as check_out, o.end_date::text as end_date, r.total
       from stay s join room_occupancy o on o.stay_id = s.id join reservation r on r.id = s.reservation_id
      where s.reservation_id = $1`,
    [reservationId],
  );
  expect(rows).toEqual([{ check_out: today, end_date: today, total: 75000 }]);
  await expect(page.locator('[data-field="balance"]')).toHaveText(/R\$\s750,00/);
});

test('reserva futura: sem botão de check-in, com o motivo na ficha', async ({ page }) => {
  const de = addDays(today, 5);
  await seedReservation(db, tenantId, {
    guest: 'Rui Prado',
    code: 'FUT345',
    roomId: seed.rooms.r101,
    ratePlanId: seed.plans.standard,
    checkIn: de,
    checkOut: addDays(de, 2),
    nightly: 25000,
  });
  await page.goto(`/${SLUG}/reservas/FUT345`);
  await expect(
    page.getByText(
      `O check-in só pode ser feito a partir de ${de.slice(8, 10)}/${de.slice(5, 7)}.`,
    ),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Fazer check-in' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Marcar não comparecimento' })).toHaveCount(0);
});

test.describe('celular', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('não comparecimento depois do corte: libera o quarto e retém o sinal', async ({ page }) => {
    const ontem = addDays(today, -1);
    const { reservationId } = await seedReservation(db, tenantId, {
      guest: 'Davi Assunção',
      code: 'NSH567',
      roomId: seed.rooms.r102,
      ratePlanId: seed.plans.superior,
      checkIn: ontem,
      checkOut: addDays(today, 1),
      nightly: 25000,
    });
    await db.query(
      `insert into payment (id, tenant_id, reservation_id, kind, method, amount, status)
       values (gen_random_uuid(), $1, $2, 'DEPOSIT', 'PIX_MANUAL', 15000, 'APPROVED')`,
      [tenantId, reservationId],
    );
    await page.goto(`/${SLUG}/reservas/NSH567`);
    // Chegada ontem, sem check-in: passou do corte (18:00) e ainda dá para fazer o check-in.
    await expect(page.getByRole('button', { name: 'Fazer check-in' })).toBeVisible();
    await expectMobileFriendly(page);

    await page.getByRole('button', { name: 'Marcar não comparecimento' }).click();
    const sheet = page.getByRole('dialog', { name: 'Marcar não comparecimento' });
    await expect(sheet.getByText(/R\$\s150,00/)).toBeVisible();
    await page.screenshot({ path: path.join(SHOTS, 'v8-no-show-celular.png') });
    await sheet.getByRole('button', { name: 'Marcar não comparecimento' }).click();
    await expect(sheet).toBeHidden();
    await expect(
      page.locator('main header').getByText('Não compareceu', { exact: true }),
    ).toBeVisible();
    await expect(page.getByText(/o que foi pago, R\$\s150,00, fica retido/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Fazer check-in' })).toHaveCount(0);
    await expectMobileFriendly(page);

    const { rows } = await db.query<{ active: boolean }>(
      `select o.active from room_occupancy o join stay s on s.id = o.stay_id
        where s.reservation_id = $1`,
      [reservationId],
    );
    expect(rows).toEqual([{ active: false }]);
  });

  test('cria uma reserva pelo formulário, sem rolagem lateral e com alvos de 44px', async ({
    page,
  }) => {
    await page.goto(`/${SLUG}/reservas/nova`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Nova reserva');
    const form = page.getByRole('form', { name: 'Nova reserva' });
    await form.getByLabel('Tipo de quarto').selectOption({ label: 'Superior' });
    await expect(form.getByLabel('Quarto', { exact: true })).toHaveValue(seed.rooms.r102);
    await form.getByLabel('Entrada').fill(addDays(today, 20));
    await form.getByLabel('Saída').fill(addDays(today, 22));
    await form.getByLabel('Nome do hóspede').fill('Marta Quintela');
    await form.getByLabel('E-mail (opcional)').fill('marta@example.com');
    await expect(form.locator('[data-field="total"]')).toHaveText(/R\$\s600,00/);
    await expectMobileFriendly(page);

    await form.getByRole('button', { name: 'Criar reserva' }).click();
    await page.waitForURL(new RegExp(`/${SLUG}/reservas/[A-Z0-9]{6}$`));
    await expect(page.locator('[data-field="balance"]')).toHaveText(/R\$\s600,00/);
    await expect(page.getByRole('link', { name: /marta@example\.com/ })).toBeVisible();
    await expectMobileFriendly(page);
  });

  test('gera o link de pagamento do balcão e abre o Pix manual do hóspede', async ({
    page,
    context,
    browser,
    baseURL,
  }) => {
    const pixKey = 'pix@reservasmar.com.br';
    await db.query(
      `insert into tenant_settings (tenant_id, public_booking_enabled, pix_key, pix_key_type,
                                    pix_holder_name, updated_at)
       values ($1, true, $2, 'EMAIL', 'Pousada Reservas do Mar', now())
       on conflict (tenant_id) do update set pix_key = $2, pix_key_type = 'EMAIL'`,
      [tenantId, pixKey],
    );
    const de = addDays(today, 90);
    await page.goto(
      `/${SLUG}/reservas/nova?quarto=${seed.rooms.r101}&de=${de}&ate=${addDays(de, 2)}`,
    );
    const form = page.getByRole('form', { name: 'Nova reserva' });
    await form.getByLabel('Nome do hóspede').fill('Clara Reis');
    await form.getByLabel('WhatsApp (opcional)').fill('(11) 98765-4321');
    await form.getByRole('checkbox', { name: /Aguardar sinal/ }).check();
    await form.getByRole('button', { name: 'Criar reserva' }).click();
    await page.waitForURL(new RegExp(`/${SLUG}/reservas/[A-Z0-9]{6}$`));

    const generate = page.getByRole('button', { name: 'Gerar link de pagamento' });
    await expect(generate).toBeVisible();
    expect((await generate.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await generate.click();
    const copy = page.getByRole('button', { name: 'Copiar', exact: true });
    await expect(copy).toBeFocused();
    const send = page.getByRole('link', { name: 'Enviar pelo WhatsApp' });
    await expect(send).toHaveAttribute('href', /^https:\/\/wa\.me\/5511987654321\?text=/);
    await expect(send).toHaveAttribute('target', '_blank');

    const publicLink = page.getByRole('link', { name: new RegExp(`/reservar/${SLUG}/r/`) });
    const href = await publicLink.getAttribute('href');
    expect(href).toMatch(new RegExp(`/reservar/${SLUG}/r/[A-Za-z0-9_-]{43}$`));
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await copy.click();
    await expect(page.getByRole('status').filter({ hasText: 'Link copiado.' })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(href);

    await page.reload();
    await expect(publicLink).toHaveAttribute('href', href!);
    await expect(generate).toHaveCount(0);

    const guest = await browser.newContext({ baseURL });
    try {
      const publicPage = await guest.newPage();
      await publicPage.goto(href!);
      await expect(publicPage.getByText('Chave Pix (E-mail)', { exact: true })).toBeVisible();
      await expect(publicPage.getByText(pixKey, { exact: true })).toBeVisible();
    } finally {
      await guest.close();
    }
  });

  test('reembolso pedido pela recepção: aparece na lista e o dono aprova pela ficha', async ({
    page,
  }) => {
    const de = addDays(today, 40);
    const { reservationId } = await seedReservation(db, tenantId, {
      guest: 'Paula Nogueira',
      code: 'PED789',
      roomId: seed.rooms.r101,
      ratePlanId: seed.plans.standard,
      checkIn: de,
      checkOut: addDays(de, 2),
      nightly: 25000,
    });
    // O que o cancelamento pela recepção deixa: cancelada, quarto livre, pedido pendente.
    await db.query(
      `update reservation set status = 'CANCELLED', cancelled_at = now() where id = $1`,
      [reservationId],
    );
    await db.query(
      `update room_occupancy set active = false
        where stay_id in (select id from stay where reservation_id = $1)`,
      [reservationId],
    );
    await db.query(
      `insert into payment (id, tenant_id, reservation_id, kind, method, amount, status)
       values (gen_random_uuid(), $1, $2, 'DEPOSIT', 'PIX_MANUAL', 30000, 'APPROVED')`,
      [tenantId, reservationId],
    );
    await db.query(
      `insert into refund_request
         (id, tenant_id, reservation_id, amount, reason, by_hotel, pct, requested_by_user_id)
       values (gen_random_uuid(), $1, $2, 30000, 'Hóspede adoeceu', false, 100, 'recepcao-e2e')`,
      [tenantId, reservationId],
    );

    await page.goto(`/${SLUG}/reservas`);
    const queue = page.getByRole('region', { name: /Reembolsos a aprovar/ });
    await expect(queue).toContainText('1');
    await expect(queue).toContainText('Pela política (100%)');
    await expectMobileFriendly(page);
    await queue.getByRole('link', { name: /Paula Nogueira/ }).click();
    await page.waitForURL(new RegExp(`/${SLUG}/reservas/PED789$`));

    await expect(page.getByText(/Reembolso de R\$\s300,00\s+aguardando aprovação/)).toBeVisible();
    await expect(page.getByText('Motivo: Hóspede adoeceu')).toBeVisible();
    await expect(page.getByRole('status').getByText('Pela política (100%)')).toBeVisible();
    // Cancelada: nada a receber, mesmo com total maior que o pago.
    await expect(page.locator('[data-field="balance"]')).toHaveText('Sem saldo a receber');
    await expectMobileFriendly(page);
    await page.screenshot({
      path: path.join(SHOTS, 'v7-pedido-pendente-celular.png'),
      fullPage: true,
    });

    await page.getByRole('button', { name: 'Aprovar reembolso' }).click();
    const dialog = page.getByRole('dialog', { name: 'Aprovar reembolso' });
    await expect(dialog.getByLabel('Forma do estorno')).toHaveValue('PIX_MANUAL');
    await dialog.getByLabel('Forma do estorno').selectOption({ label: 'Dinheiro' });
    await dialog.getByRole('button', { name: /Aprovar e estornar R\$\s300,00/ }).click();
    await expect(dialog).toBeHidden();

    await expect(page.getByText(/Reembolso de R\$\s300,00\s+aprovado em/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Aprovar reembolso' })).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Pagamentos' })).toContainText(
      'Dinheiro, estorno',
    );

    await page.goto(`/${SLUG}/reservas`);
    await expect(page.getByRole('region', { name: /Reembolsos a aprovar/ })).toHaveCount(0);
  });
});
