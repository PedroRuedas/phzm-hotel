import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { type Browser, expect, type Page, test } from '@playwright/test';
import pg from 'pg';

import { hotelLider } from '@/brands/hotel-lider/brand';
import { setTenantBrand } from '@/modules/tenants/brand';

import { e2eOwnerUrl } from './support/db-urls';
import { resetAuthRateLimits } from './support/rate-limits';

/**
 * Marca por hotel. O hotel nasce pelo cadastro de verdade e recebe a marca pela conexão
 * owner (o mesmo caminho do `pnpm brand:set`). Confere a lateral, os portais (folha "Mais"),
 * o modo escuro, a volta ao tema do Phzm ao sair e o hotel sem marca.
 */
const BRANDED = {
  name: 'Rafael Moreira',
  email: 'rafael@farolazul.com.br',
  password: 'senha-forte-123',
  hotel: 'Pousada Farol Azul',
  slug: 'pousada-farol-azul',
};
const PLAIN = {
  name: 'Beatriz Lima',
  email: 'beatriz@ventosul.com.br',
  password: 'senha-forte-123',
  hotel: 'Pousada Vento Sul',
  slug: 'pousada-vento-sul',
};
const STATE = path.join(os.tmpdir(), `phzm-e2e-branding-${process.pid}.json`);

/**
 * `--primary` de `:root` em globals.css: o tema do Phzm, sem marca. O build minifica o CSS e
 * pode reescrever a cor (oklch → lab), por isso a comparação é pela cor pintada (sRGB).
 */
const PHZM_PRIMARY = /^:root\s*\{[^}]*--primary:\s*([^;]+);/m
  .exec(readFileSync(path.resolve(__dirname, '../../src/app/globals.css'), 'utf8'))![1]!
  .trim();

let db: pg.Client;

test.describe.configure({ mode: 'serial' });
test.use({ storageState: STATE });

async function signUp(page: Page, owner: typeof BRANDED): Promise<void> {
  await page.goto('/cadastro');
  await page.getByLabel('Seu nome').fill(owner.name);
  await page.getByLabel('E-mail').fill(owner.email);
  await page.getByLabel('Senha').fill(owner.password);
  await page.getByLabel('Nome da pousada').fill(owner.hotel);
  await page.getByRole('checkbox', { name: /Li e aceito/ }).check();
  await page.getByRole('button', { name: 'Criar minha conta' }).click();
  await expect(page).toHaveURL(new RegExp(`/${owner.slug}$`));
}

async function freshPage(browser: Browser, baseURL: string | undefined): Promise<Page> {
  const ctx = await browser.newContext({ baseURL, storageState: undefined });
  return ctx.newPage();
}

/** Valor de uma variável CSS no `<html>` (onde a marca é aplicada). */
function rootVar(page: Page, name: string): Promise<string> {
  return page.evaluate(
    (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim(),
    name,
  );
}

/** `href` de todos os `<link rel="icon">` da página (sem a query de cache, se houver). */
function iconHrefs(page: Page): Promise<string[]> {
  return page
    .locator('link[rel="icon"]')
    .evaluateAll((links) => links.map((l) => (l.getAttribute('href') ?? '').split('?')[0]!));
}

/** Cor computada que o navegador dá a um valor CSS, para comparar com a de um elemento. */
function computedColor(page: Page, value: string): Promise<string> {
  return page.evaluate((v) => {
    const probe = document.createElement('span');
    probe.style.color = v;
    document.body.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  }, value);
}

/** Pinta a cor num canvas e devolve o pixel [r, g, b]: compara cores escritas de jeitos diferentes. */
function paintedRgb(page: Page, value: string): Promise<number[]> {
  return page.evaluate((v) => {
    const ctx = document.createElement('canvas').getContext('2d')!;
    ctx.fillStyle = v;
    ctx.fillRect(0, 0, 1, 1);
    return [...ctx.getImageData(0, 0, 1, 1).data.slice(0, 3)];
  }, value);
}

async function expectSameColor(page: Page, actual: string, expected: string): Promise<void> {
  const [a, e] = [await paintedRgb(page, actual), await paintedRgb(page, expected)];
  // Arredondamento de conversão entre espaços de cor: até 1 por canal.
  expect(
    a.every((c, i) => Math.abs(c - e[i]!) <= 1),
    `${actual} ≠ ${expected}`,
  ).toBe(true);
}

test.beforeAll(async ({ browser, baseURL }) => {
  db = new pg.Client(e2eOwnerUrl());
  await db.connect();
  await resetAuthRateLimits(db);

  const page = await freshPage(browser, baseURL);
  await signUp(page, BRANDED);
  await setTenantBrand(db, { tenantSlug: BRANDED.slug, brandKey: hotelLider.key });
  await page.context().storageState({ path: STATE });
  await page.context().close();
});

test.afterAll(async () => {
  await db?.end();
});

test('desktop: lateral com a logo do hotel, cores da marca e favicon', async ({ page }) => {
  await page.goto(`/${BRANDED.slug}`);
  const sidebar = page.locator('aside');

  await expect(sidebar.getByRole('img', { name: hotelLider.logo.alt })).toBeVisible();
  await expect(sidebar.getByText('por Phzm Hotel')).toBeVisible();
  await expect(sidebar.getByText('Painel de gestão')).toBeVisible();
  await expect(page).toHaveTitle('Painel · Hoje · Hotel Líder');
  await expect(page.getByRole('heading', { name: 'Chegadas' })).toBeVisible();
  await expect(page.getByText('Nenhuma prevista hoje', { exact: true })).toHaveCount(2);
  await expect(page.getByText('Nenhum pendente', { exact: true })).toBeVisible();
  // O monograma "P" do BrandMark do Phzm sai da lateral.
  await expect(sidebar.getByText('P', { exact: true })).toHaveCount(0);

  expect(await rootVar(page, '--primary')).toBe(hotelLider.light.primary);
  // Só o ícone da marca: nenhum favicon do Phzm competindo com ele.
  expect(await iconHrefs(page)).toEqual([hotelLider.icon]);

  await sidebar.getByRole('link', { name: 'Mapa' }).click();
  await expect(page).toHaveTitle('Painel · Mapa · Hotel Líder');
  const publicLink = page.getByRole('link', { name: 'Ver vitrine pública' });
  await expect(publicLink).toHaveAttribute('href', `/reservar/${BRANDED.slug}`);
  await expect(publicLink).toHaveAttribute('target', '_blank');
});

test('favicon: login do hotel só com o da marca; /entrar com o do Phzm', async ({
  browser,
  baseURL,
}) => {
  const page = await freshPage(browser, baseURL);
  await page.goto(`/entrar/${BRANDED.slug}`);
  expect(await iconHrefs(page)).toEqual([hotelLider.icon]);
  await page.goto('/entrar');
  expect(await iconHrefs(page)).toEqual(['/favicon.ico']);
  await page.context().close();
});

test('celular: logo no cabeçalho e a folha "Mais" (portal) com as cores da marca', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  // Quartos fica na folha "Mais": o item ativo lá dentro usa a cor primária.
  await page.goto(`/${BRANDED.slug}/quartos`);

  const mobileHeader = page.getByRole('banner').filter({ hasText: 'Painel de gestão' });
  await expect(mobileHeader.getByRole('img', { name: hotelLider.logo.alt })).toHaveCSS(
    'mix-blend-mode',
    'lighten',
  );
  await expect(mobileHeader.getByRole('link', { name: 'Ver vitrine pública' })).toHaveCSS(
    'height',
    '44px',
  );

  await page
    .getByRole('navigation', { name: 'Navegação rápida' })
    .getByRole('button', { name: 'Mais' })
    .click();
  const sheet = page.getByRole('dialog', { name: 'Mais opções' });
  await expect(sheet).toBeVisible();
  const publicLink = sheet.getByRole('link', { name: 'Ver vitrine pública' });
  await expect(publicLink).toHaveAttribute('href', `/reservar/${BRANDED.slug}`);
  await expect(publicLink).toHaveAttribute('target', '_blank');
  await expect(publicLink).toHaveCSS('min-height', '48px');

  const active = sheet.getByRole('link', { name: 'Quartos' });
  const activeColor = await active.evaluate((el) => getComputedStyle(el).color);
  expect(activeColor).toBe(await computedColor(page, hotelLider.light.primary!));
  expect(
    await sheet.evaluate((el) => getComputedStyle(el).getPropertyValue('--primary').trim()),
  ).toBe(hotelLider.light.primary);
});

test('modo escuro: a marca vence o .dark de globals.css', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto(`/${BRANDED.slug}`);
  await expect(page.locator('html')).toHaveClass(/\bdark\b/);
  expect(await rootVar(page, '--primary')).toBe(hotelLider.dark.primary);
});

test('hotel sem marca continua com o BrandMark e o tema do Phzm', async ({ browser, baseURL }) => {
  const page = await freshPage(browser, baseURL);
  await signUp(page, PLAIN);
  const sidebar = page.locator('aside');

  await expect(sidebar.getByText('P', { exact: true })).toBeVisible();
  await expect(sidebar.getByText('Phzm Hotel', { exact: true })).toBeVisible();
  await expect(sidebar.getByText('por Phzm Hotel')).toHaveCount(0);
  await expect(sidebar.getByRole('img')).toHaveCount(0);
  await expectSameColor(page, await rootVar(page, '--primary'), PHZM_PRIMARY);
  await page.context().close();
});

test('ao sair, /entrar volta ao tema do Phzm', async ({ page }) => {
  await page.goto(`/${BRANDED.slug}`);
  expect(await rootVar(page, '--primary')).toBe(hotelLider.light.primary);

  await page.locator('aside').getByRole('button', { name: 'Sair' }).click();
  await expect(page).toHaveURL(/\/entrar$/);
  await expect.poll(() => rootVar(page, '--primary')).not.toBe(hotelLider.light.primary);
  await expectSameColor(page, await rootVar(page, '--primary'), PHZM_PRIMARY);
});

test('/entrar/<slug> com marca: logo, cores e nome do hotel; o login leva ao hotel', async ({
  browser,
  baseURL,
}) => {
  const page = await freshPage(browser, baseURL);
  await page.goto(`/entrar/${BRANDED.slug}`);

  await expect(page.getByRole('img', { name: hotelLider.logo.alt }).first()).toBeVisible();
  await expect(page.getByText(`Bem-vindo à recepção do ${hotelLider.displayName}.`)).toBeVisible();
  await expect(page.getByText('por Phzm Hotel').first()).toBeVisible();
  expect(await rootVar(page, '--primary')).toBe(hotelLider.light.primary);
  await expect(page).toHaveTitle(new RegExp(hotelLider.displayName));

  await page.getByLabel('E-mail').fill(BRANDED.email);
  await page.getByLabel('Senha').fill(BRANDED.password);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page).toHaveURL(new RegExp(`/${BRANDED.slug}$`));
  await expect(page.locator('aside').getByRole('img', { name: hotelLider.logo.alt })).toBeVisible();
  await expect(page).toHaveTitle(new RegExp(hotelLider.displayName));
  await page.context().close();
});

test('/entrar/<slug> sem marca mantém o hotel e slug inexistente redireciona para /entrar', async ({
  browser,
  baseURL,
}) => {
  const page = await freshPage(browser, baseURL);
  await page.goto(`/entrar/${PLAIN.slug}`);
  await expect(page).toHaveURL(new RegExp(`/entrar/${PLAIN.slug}$`));
  await expect(page.getByRole('heading', { name: 'Área do hotel' })).toBeVisible();
  await expect(page.getByRole('img', { name: hotelLider.logo.alt })).toHaveCount(0);
  for (const slug of ['nao-existe', 'Fora-Do-Formato']) {
    await page.goto(`/entrar/${slug}`);
    await expect(page).toHaveURL(/\/entrar$/);
    await expect(page.getByRole('img', { name: hotelLider.logo.alt })).toHaveCount(0);
  }
  await page.context().close();
});
