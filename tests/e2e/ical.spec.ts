import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { expect, type Page, test } from '@playwright/test';
import pg from 'pg';

import { e2eOwnerUrl } from './support/db-urls';
import { resetAuthRateLimits } from './support/rate-limits';
import {
  addDays,
  seedOwner,
  seedReservation,
  seedRooms,
  todayInSaoPaulo,
  type MapSeed,
} from './support/map-seed';

/**
 * Calendários do quarto (Fase 4): um servidor http local faz o papel do Booking e serve o
 * `.ics`. O dono cadastra o link, sincroniza, vê o bloqueio no mapa e a reserva de balcão
 * recusada nas mesmas noites, copia o link de exportação para o Airbnb e, quando o canal
 * vende uma noite já reservada aqui, vê o conflito em "Hoje" (a reserva não é mexida).
 */
const SLUG = 'pousada-calendario-sol';
const OWNER = {
  name: 'Helena Prates',
  email: 'helena@calendariosol.com.br',
  password: 'senha-forte-123',
};
const STATE = path.join(os.tmpdir(), `phzm-e2e-ical-${process.pid}.json`);

let db: pg.Client;
let tenantId: string;
let seed: MapSeed;
let server: http.Server;
let feedUrl: string;
let icsBody = '';

const today = todayInSaoPaulo();
const blockStart = addDays(today, 3);
const blockEnd = addDays(today, 5);
const localIn = addDays(today, 8);
const localOut = addDays(today, 10);

function ymd(date: string): string {
  return date.replaceAll('-', '');
}

function ics(events: Array<{ uid: string; start: string; end: string }>): string {
  const body = events.flatMap((e) => [
    'BEGIN:VEVENT',
    `UID:${e.uid}`,
    `DTSTART;VALUE=DATE:${ymd(e.start)}`,
    `DTEND;VALUE=DATE:${ymd(e.end)}`,
    'SUMMARY:CLOSED - Not available',
    'END:VEVENT',
  ]);
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Canal de teste//PT',
    ...body,
    'END:VCALENDAR',
    '',
  ].join('\r\n');
}

test.describe.configure({ mode: 'serial' });
test.use({ storageState: STATE });

test.beforeAll(async ({ browser, baseURL }) => {
  server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/calendar; charset=utf-8' });
    res.end(icsBody);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  feedUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/booking/101.ics`;

  db = new pg.Client(e2eOwnerUrl());
  await db.connect();
  await resetAuthRateLimits(db);
  ({ tenantId } = await seedOwner(db, {
    slug: SLUG,
    hotelName: 'Pousada Calendário Sol',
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
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
});

test.beforeEach(async () => {
  await resetAuthRateLimits(db);
  seed = await seedRooms(db, tenantId);
  await db.query(`delete from rate_limit_hit where key like 'booking:create:ip:%'`);
  await db.query(`delete from rate_limit_hit where key like 'ical:sync:%'`);
  icsBody = ics([{ uid: 'reserva-booking-1@canal', start: blockStart, end: blockEnd }]);
});

/**
 * Espera o aviso (toast) da própria ação desta chamada, nunca um texto de estado que já pode
 * estar na tela desde a sincronização anterior (spec da 5B, §5.7).
 */
async function syncNow(page: Page, expectedToast: string) {
  await db.query(`delete from rate_limit_hit where key like 'ical:sync:%'`);
  await page.getByRole('button', { name: 'Sincronizar agora' }).click();
  await expect(page.getByText(expectedToast, { exact: true })).toBeVisible();
}

/** Sem rolagem horizontal e com alvos de toque de 44px nos controles. */
async function expectMobileFriendly(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, 'rolagem horizontal').toBeLessThanOrEqual(0);
  const controls = page.locator(
    'main input:not([type=hidden]):visible, main select:visible, main button:visible',
  );
  const count = await controls.count();
  expect(count).toBeGreaterThan(0);
  for (let i = 0; i < count; i++) {
    const box = await controls.nth(i).boundingBox();
    expect(box, `controle ${i} sem caixa`).not.toBeNull();
    expect(box!.height, `controle ${i} com menos de 44px`).toBeGreaterThanOrEqual(44);
  }
}

test('dono importa o calendário do Booking, bloqueia o mapa e exporta para o Airbnb', async ({
  page,
  context,
  request,
}) => {
  await page.goto(`/${SLUG}/quartos`);
  await page.getByText('Quarto 101', { exact: true }).click();
  await page.getByRole('link', { name: /Calendários do quarto 101/ }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Calendários do quarto 101');

  const add = page.getByRole('form', { name: 'Adicionar calendário externo' });
  await add.getByLabel('Canal').selectOption('BOOKING');
  await add.getByLabel('Link do calendário (iCal)').fill(feedUrl);
  await add.getByRole('button', { name: 'Adicionar calendário' }).click();

  const feeds = page.getByRole('list', { name: 'Calendários importados' });
  await expect(feeds.getByRole('listitem')).toHaveCount(1);
  // A tela mostra só o domínio: o caminho do link é segredo.
  await expect(feeds).toContainText('127.0.0.1');
  await expect(feeds).not.toContainText('/booking/101.ics');
  await syncNow(page, 'Calendário sincronizado.');

  // O link "para o Airbnb" não leva nome de hóspede, e traz o bloqueio do Booking.
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.getByRole('button', { name: 'Copiar link para o Airbnb' }).click();
  await expect(page.getByText('Link copiado.')).toBeVisible();
  const exportUrl = (await page
    .getByLabel('Link para o Airbnb', { exact: true })
    .textContent())!.trim();
  expect(exportUrl).toMatch(/\/ical\/[\w-]+\.ics$/);
  const exported = await request.get(exportUrl);
  expect(exported.status()).toBe(200);
  expect(exported.headers()['content-type']).toContain('text/calendar');
  const text = await exported.text();
  expect(text).toContain('SUMMARY:Indisponível');
  expect(text).toContain(`DTSTART;VALUE=DATE:${ymd(blockStart)}`);

  // O mapa mostra o bloqueio externo nas noites vendidas no canal.
  await page.goto(`/${SLUG}/mapa`);
  await expect(page.getByRole('button', { name: /Calendário externo.*Quarto 101/ })).toBeVisible();

  // Reserva de balcão nas mesmas noites: o quarto aparece ocupado.
  await page.goto(
    `/${SLUG}/reservas/nova?quarto=${seed.rooms.r101}&de=${blockStart}&ate=${addDays(blockStart, 1)}`,
  );
  const quarto = page.getByRole('form', { name: 'Nova reserva' }).getByLabel('Quarto', {
    exact: true,
  });
  await expect(quarto).toHaveAccessibleDescription('Esse quarto já está ocupado nessas datas.');
});

test('canal vende noite já reservada aqui: conflito em Hoje, reserva intacta', async ({ page }) => {
  await seedReservation(db, tenantId, {
    guest: 'Caio Brandão',
    code: 'CAI456',
    roomId: seed.rooms.r101,
    ratePlanId: seed.plans.standard,
    checkIn: localIn,
    checkOut: localOut,
    nightly: 25000,
  });

  await page.goto(`/${SLUG}/quartos/${seed.rooms.r101}/calendarios`);
  const add = page.getByRole('form', { name: 'Adicionar calendário externo' });
  await add.getByLabel('Link do calendário (iCal)').fill(feedUrl);
  await add.getByRole('button', { name: 'Adicionar calendário' }).click();
  await syncNow(page, 'Calendário sincronizado.');

  // O canal passa a vender também noites da reserva local.
  icsBody = ics([
    { uid: 'reserva-booking-1@canal', start: blockStart, end: blockEnd },
    { uid: 'reserva-booking-2@canal', start: localIn, end: addDays(localIn, 1) },
  ]);
  await syncNow(page, 'Sincronizado, com 1 conflito: veja o aviso em Hoje.');
  await expect
    .poll(
      async () =>
        (
          await db.query(
            "select count(*)::int as n from sync_conflict where tenant_id = $1 and status = 'OPEN'",
            [tenantId],
          )
        ).rows[0].n,
    )
    .toBe(1);

  await page.goto(`/${SLUG}`);
  const conflicts = page.getByRole('article', { name: /Conflitos de calendário/ });
  await expect(conflicts).toContainText('Conflitos de calendário (1)');
  await expect(conflicts.getByRole('link', { name: /choca com a reserva CAI456/ })).toBeVisible();

  // A reserva local segue confirmada, no mesmo quarto, com a ocupação ativa.
  const stays = await db.query(
    `select r.status, s.room_id, o.active
       from stay s
       join reservation r on r.id = s.reservation_id
       join room_occupancy o on o.stay_id = s.id
      where r.tenant_id = $1 and r.code = 'CAI456'`,
    [tenantId],
  );
  expect(stays.rows).toEqual([{ status: 'CONFIRMED', room_id: seed.rooms.r101, active: true }]);
});

test('no celular: sem rolagem horizontal e alvos de 44px', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/${SLUG}/quartos/${seed.rooms.r101}/calendarios`);
  await expect(page.getByRole('heading', { name: 'Enviar para os canais' })).toBeVisible();
  await expectMobileFriendly(page);
});
