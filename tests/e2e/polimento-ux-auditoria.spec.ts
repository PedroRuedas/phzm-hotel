import { expect, test } from '@playwright/test';
import pg from 'pg';

import { createRoomTypeAsOwner } from '../setup/factories';
import { e2eOwnerUrl } from './support/db-urls';
import {
  addDays,
  seedOwner,
  seedReservation,
  seedRooms,
  todayInSaoPaulo,
} from './support/map-seed';
import { resetAuthRateLimits } from './support/rate-limits';

test('landing: skip link e atalhos cabem no celular', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto('/');
  await page.keyboard.press('Tab');
  const skip = page.getByRole('link', { name: 'Pular para o conteúdo' });
  await expect(skip).toBeFocused();
  await skip.press('Enter');
  await expect(page.locator('main')).toBeFocused();
  const nav = page.getByRole('navigation', { name: 'Navegação principal' });
  await expect(nav.getByRole('link', { name: 'Preços' })).toHaveAttribute('href', '#precos');
  await expect(nav.getByRole('link', { name: 'Dúvidas' })).toHaveAttribute('href', '#duvidas');
  await expect(nav.getByRole('link', { name: 'Entrar' })).toHaveAttribute('href', '/entrar');
  await expect(nav.getByRole('link', { name: 'Começar teste' })).toHaveAttribute(
    'href',
    '/cadastro',
  );
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
});

test('confirmação de exclusões e subtotal de consumo', async ({ page }) => {
  const db = new pg.Client(e2eOwnerUrl());
  await db.connect();
  const slug = 'pousada-polimento-auditoria';
  const email = 'dono@polimento.example.com';
  const password = 'senha-forte-123';
  try {
    await resetAuthRateLimits(db);
    const { tenantId } = await seedOwner(db, {
      slug,
      email,
      password,
      hotelName: 'Pousada Polimento',
      name: 'Dono Polimento',
    });
    const seed = await seedRooms(db, tenantId);
    await createRoomTypeAsOwner(db, tenantId, { name: 'Tipo vazio' });
    const today = todayInSaoPaulo();
    await seedReservation(db, tenantId, {
      guest: 'Maria',
      code: 'POL123',
      roomId: seed.rooms.r101,
      ratePlanId: seed.plans.standard,
      checkIn: today,
      checkOut: addDays(today, 1),
      nightly: 25000,
    });

    await page.goto('/entrar');
    await page.getByLabel('E-mail').fill(email);
    await page.getByLabel('Senha').fill(password);
    await page.getByRole('button', { name: 'Entrar' }).click();
    await expect(page).toHaveURL(new RegExp(`/${slug}$`));

    await page.goto(`/${slug}/quartos`);
    const type = page.getByRole('region', { name: 'Tipo vazio' });
    await type.getByText('Editar tipo', { exact: true }).click();
    const removeType = type.getByRole('button', { name: 'Excluir tipo Tipo vazio' });
    await removeType.click();
    await expect(type.getByRole('button', { name: 'Confirmar exclusão' })).toBeVisible();
    await type.getByRole('button', { name: 'Cancelar' }).click();
    await expect(removeType).toBeFocused();
    await removeType.click();
    await type.getByRole('button', { name: 'Confirmar exclusão' }).click();
    await expect(type).toHaveCount(0);

    await page.goto(`/${slug}/quartos/${seed.rooms.r101}/calendarios`);
    const addFeed = page.getByRole('form', { name: 'Adicionar calendário externo' });
    await addFeed.getByLabel('Link do calendário (iCal)').fill('https://example.com/booking.ics');
    await addFeed.getByRole('button', { name: 'Adicionar calendário' }).click();
    const feeds = page.getByRole('list', { name: 'Calendários importados' });
    await expect(feeds.getByRole('listitem')).toHaveCount(1);
    const remove = page.getByRole('form', { name: /Remover calendário do Booking/ });
    await remove.getByRole('button', { name: /Remover calendário do Booking/ }).click();
    await expect(remove.getByRole('button', { name: 'Confirmar remoção' })).toBeVisible();
    await remove.getByRole('button', { name: 'Cancelar' }).click();
    await expect(feeds.getByRole('listitem')).toHaveCount(1);
    await remove.getByRole('button', { name: /Remover calendário do Booking/ }).click();
    await remove.getByRole('button', { name: 'Confirmar remoção' }).click();
    await expect(feeds.getByRole('listitem')).toHaveCount(0);

    await page.goto(`/${slug}/reservas/POL123`);
    await page.getByRole('button', { name: 'Lançar consumo' }).click();
    const charge = page.getByRole('dialog', { name: 'Lançar consumo' });
    await charge.getByLabel('Descrição').fill('Frigobar');
    await charge.getByLabel('Preço unitário').fill('7,50');
    await expect(charge.getByRole('status')).toContainText(/R\$\s7,50/);
    await charge.getByLabel('Quantidade').fill('2');
    await expect(charge.getByRole('status')).toContainText(/R\$\s15,00/);
    await charge.getByLabel('Preço unitário').fill('abc');
    await expect(charge.getByRole('status')).toContainText('—');
    await charge.getByLabel('Preço unitário').fill('7,50');
    await charge.getByRole('button', { name: 'Lançar na conta' }).click();
    await expect(charge).toBeHidden();
    const account = page.getByRole('region', { name: 'Conta', exact: true });
    await expect(account.getByRole('button', { name: 'Estornar Frigobar' })).toBeVisible();

    await page.goto(`/${slug}/auditoria`);
    const filters = page.getByRole('form', { name: 'Filtrar auditoria' });
    await filters.getByLabel('Categoria ou ação').fill('ical');
    await filters.getByRole('button', { name: 'Filtrar' }).click();
    const table = page.getByRole('table', { name: 'Registros de auditoria' });
    await expect(table).toContainText('ical.feed_removed');
    await expect(table).not.toContainText('folio.item_added');
  } finally {
    await db.end();
  }
});
