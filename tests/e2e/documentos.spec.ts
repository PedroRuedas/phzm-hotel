import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { type Browser, type BrowserContext, expect, type Page, test } from '@playwright/test';
import pg from 'pg';

import { e2eOwnerUrl } from './support/db-urls';
import {
  addDays,
  seedOwner,
  seedReservation,
  seedRooms,
  todayInSaoPaulo,
  type MapSeed,
} from './support/map-seed';
import { expectMobileFriendly } from './support/mobile';
import { resetAuthRateLimits } from './support/rate-limits';

/**
 * Fotos de documento (Fase 5B, Tarefa 9c), no celular (390×844). A recepção anexa um JPEG,
 * vê e apaga; anexa um PDF e baixa. O hóspede, pelo link do pré-check-in, cadastra um
 * acompanhante, manda a foto do passaporte e informa raça e deficiência: enquanto a foto sobe,
 * "Enviar ficha" fica desabilitado (Review Focus 1). Depois a recepção vê as duas fichas
 * completas e "Informado".
 */
const SLUG = 'pousada-documentos-mar';
const HOTEL = 'Pousada Documentos do Mar';
const PASSWORD = 'senha-forte-123';
const OWNER = { name: 'Clara Nunes', email: 'clara@documentosmar.com.br' };
const MOBILE = { width: 390, height: 844 };
const STATE = path.join(os.tmpdir(), `phzm-e2e-documentos-dono-${process.pid}.json`);
const PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << >>\n%%EOF\n');

let db: pg.Client;
let tenantId: string;
let seed: MapSeed;
let signedIn = false;
const contexts: BrowserContext[] = [];
const today = todayInSaoPaulo();

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  db = new pg.Client(e2eOwnerUrl());
  await db.connect();
  ({ tenantId } = await seedOwner(db, {
    slug: SLUG,
    hotelName: HOTEL,
    ...OWNER,
    password: PASSWORD,
  }));
  seed = await seedRooms(db, tenantId);
});

test.afterAll(async () => {
  await db?.end();
});

test.beforeEach(async () => {
  await resetAuthRateLimits(db);
  await db.query(`delete from rate_limit_hit where key like 'precheckin:%'`);
});

test.afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.close();
});

/** Página no celular: com a sessão do dono (login de verdade na primeira vez) ou sem sessão. */
async function open(browser: Browser, baseURL: string | undefined, owner: boolean): Promise<Page> {
  const base = { baseURL, locale: 'pt-BR', timezoneId: 'America/Sao_Paulo', viewport: MOBILE };
  if (owner && !signedIn) {
    const ctx = await browser.newContext(base);
    const page = await ctx.newPage();
    await page.goto('/entrar');
    await page.getByLabel('E-mail').fill(OWNER.email);
    await page.getByLabel('Senha').fill(PASSWORD);
    await page.getByRole('button', { name: 'Entrar' }).click();
    await expect(page).toHaveURL(new RegExp(`/${SLUG}$`));
    await ctx.storageState({ path: STATE });
    await ctx.close();
    signedIn = true;
  }
  const ctx = await browser.newContext({ ...base, storageState: owner ? STATE : undefined });
  contexts.push(ctx);
  return ctx.newPage();
}

/** Um JPEG de verdade (o navegador desenha e codifica), para a imagem abrir em "Ver". */
async function jpegBytes(page: Page): Promise<Buffer> {
  const dataUrl = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 64;
    canvas.height = 40;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#1d4ed8';
    ctx.fillRect(0, 0, 64, 40);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(8, 8, 20, 24);
    return canvas.toDataURL('image/jpeg', 0.9);
  });
  return Buffer.from(dataUrl.split(',')[1]!, 'base64');
}

/** A resposta do POST de upload (painel ou link): o sinal da própria ação. */
function uploadResponse(page: Page) {
  return page.waitForResponse(
    (r) => r.request().method() === 'POST' && new URL(r.url()).pathname.endsWith('/documentos'),
  );
}

/** Abre a seção "Fotos de documento" do hóspede, se ainda estiver fechada. */
async function openDocuments(guest: ReturnType<Page['locator']>) {
  const details = guest.locator('[data-field="guest-documents"]');
  if ((await details.getAttribute('open')) === null) await details.locator('summary').click();
  return details;
}

test('recepção anexa um JPEG, vê e apaga; anexa um PDF e baixa', async ({ browser, baseURL }) => {
  test.setTimeout(90_000);
  const code = 'DOCJPG';
  await seedReservation(db, tenantId, {
    guest: 'Rafael Moura',
    code,
    roomId: seed.rooms.r101,
    ratePlanId: seed.plans.standard,
    checkIn: today,
    checkOut: addDays(today, 1),
    nightly: 25000,
  });
  const desk = await open(browser, baseURL, true);
  await desk.goto(`/${SLUG}/reservas/${code}`);
  const primary = desk.locator('[data-field="reservation-guest"]').filter({ hasText: 'Principal' });
  const docs = await openDocuments(primary);
  await expect(docs.locator('summary')).toContainText('Nenhuma');

  // JPEG: anexar, ver (a imagem abre de verdade) e apagar.
  await docs.getByRole('button', { name: /^Anexar foto/ }).click();
  let dialog = desk.getByRole('dialog');
  await dialog.getByLabel('Foto ou PDF').setInputFiles({
    name: 'documento.jpg',
    mimeType: 'image/jpeg',
    buffer: await jpegBytes(desk),
  });
  await dialog.getByRole('checkbox', { name: /O hóspede autorizou/ }).check();
  let uploaded = uploadResponse(desk);
  await dialog.getByRole('button', { name: 'Anexar documento' }).click();
  expect((await uploaded).status()).toBe(200);
  await expect(dialog).toBeHidden();
  await expect(docs.locator('summary')).toContainText('1 arquivo');

  await docs.getByRole('button', { name: /^Ver Frente do documento/ }).click();
  dialog = desk.getByRole('dialog');
  const image = dialog.getByRole('img', { name: 'Frente do documento' });
  await expect(image).toBeVisible();
  await expect
    .poll(() => image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth))
    .toBe(64);
  await dialog.getByRole('button', { name: 'Apagar documento' }).click();
  await expect(desk.getByText('Documento apagado.')).toBeVisible();
  await expect(docs.locator('summary')).toContainText('Nenhuma');

  // PDF: anexar como "Outro documento" e baixar (não abre na origem do painel).
  await docs.getByRole('button', { name: /^Anexar foto/ }).click();
  dialog = desk.getByRole('dialog');
  await dialog.getByLabel('Tipo').selectOption('OTHER');
  await dialog.getByLabel('Foto ou PDF').setInputFiles({
    name: 'certidao.pdf',
    mimeType: 'application/pdf',
    buffer: PDF,
  });
  await dialog.getByRole('checkbox', { name: /O hóspede autorizou/ }).check();
  uploaded = uploadResponse(desk);
  await dialog.getByRole('button', { name: 'Anexar documento' }).click();
  expect((await uploaded).status()).toBe(200);
  await expect(dialog).toBeHidden();
  await expect(docs.locator('summary')).toContainText('1 arquivo');

  await docs.getByRole('button', { name: /^Ver Outro documento/ }).click();
  dialog = desk.getByRole('dialog');
  await expect(dialog.getByRole('img')).toHaveCount(0);
  const [download] = await Promise.all([
    desk.waitForEvent('download'),
    dialog.getByRole('link', { name: 'Baixar' }).click(),
  ]);
  const bytes = await readFile((await download.path())!);
  expect(bytes.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  await expect(dialog.getByRole('link', { name: 'Baixar' })).toHaveCSS('min-height', '44px');
  await desk.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expectMobileFriendly(desk, {
    controls: '[data-field="reservation-guest"] button:visible',
  });
});

test('hóspede manda a ficha com acompanhante, foto e dados opcionais; o envio espera a foto', async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000);
  const code = 'DOCPRE';
  await seedReservation(db, tenantId, {
    guest: 'Beatriz Lima',
    code,
    roomId: seed.rooms.r102,
    ratePlanId: seed.plans.superior,
    checkIn: today,
    checkOut: addDays(today, 1),
    nightly: 30000,
  });
  const desk = await open(browser, baseURL, true);
  await desk.goto(`/${SLUG}/reservas/${code}`);
  const card = desk.locator('[data-field="precheckin"]');
  await card.getByRole('button', { name: 'Gerar link do pré-check-in' }).click();
  const href = await card.getByRole('link', { name: /\/pre-checkin\// }).getAttribute('href');
  expect(href).toMatch(/\/pre-checkin\/[A-Za-z0-9_-]{43}$/);
  const jpeg = await jpegBytes(desk);

  const guest = await open(browser, baseURL, false);
  expect((await guest.goto(href!))?.status()).toBe(200);
  const ficha = guest.getByRole('form', { name: 'Ficha de hóspede' });
  await expect(ficha.locator('[data-field="precheckin-capacity"]')).toHaveText(
    'A reserva é para 2 pessoas. A recepção já cadastrou 1.',
  );

  // O principal.
  const me = ficha.getByRole('region', { name: 'Seus dados' });
  await me.getByLabel('Nome completo').fill('Beatriz Lima');
  await me.getByLabel('Data de nascimento').fill('1991-08-14');
  await me.getByLabel('Gênero').selectOption('MULHER');
  await me.getByLabel('Nacionalidade', { exact: true }).selectOption('BR');
  await me.getByLabel('CPF', { exact: true }).fill('529.982.247-25');
  await me.getByLabel('WhatsApp ou telefone').fill('(21) 99876-5432');
  await me.getByLabel('País de residência').selectOption('BR');
  await me.getByLabel('CEP', { exact: true }).fill('22041-001');
  await me.getByLabel('Rua', { exact: true }).fill('Avenida Atlântica');
  await me.getByLabel('Número', { exact: true }).fill('1702');
  await me.getByLabel('Bairro').fill('Copacabana');
  await me.getByLabel('Cidade', { exact: true }).fill('Rio de Janeiro');
  await me.getByRole('button', { name: 'Rio de Janeiro (RJ)', exact: true }).click();
  await me.getByLabel('Motivo da viagem').selectOption('LAZER_FERIAS');
  await me.getByLabel('Meio de transporte').selectOption('AUTOMOVEL');

  // A foto do passaporte, com a resposta do upload segurada: o envio tem que esperar.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await guest.route(
    (url) => url.pathname.endsWith('/documentos'),
    async (route) => {
      await gate;
      await route.continue();
    },
  );
  await me.getByRole('checkbox', { name: 'Concordo em guardar a foto do meu documento' }).check();
  const uploaded = uploadResponse(guest);
  await me
    .getByLabel('Passaporte', { exact: true })
    .setInputFiles({ name: 'passaporte.jpg', mimeType: 'image/jpeg', buffer: jpeg });
  const waiting = ficha.getByRole('button', { name: 'Aguarde a foto terminar de enviar' });
  await expect(waiting).toBeDisabled();
  await expect(ficha.getByRole('button', { name: 'Enviar ficha' })).toHaveCount(0);
  release();
  expect((await uploaded).status()).toBe(200);
  await expect(me.getByText('Passaporte: enviada')).toBeVisible();
  await expect(ficha.getByRole('button', { name: 'Enviar ficha' })).toBeEnabled();

  // Raça e deficiência do principal, com o consentimento específico.
  const sensitive = me.locator('[data-field="precheckin-sensitive"]');
  await sensitive.locator('summary').click();
  await sensitive.getByRole('checkbox', { name: /Quero informar raça e deficiência/ }).check();
  await sensitive.getByLabel('Raça ou cor').selectOption('PARDA');
  await sensitive.getByLabel('Tem alguma deficiência?').selectOption('NAO');

  // O acompanhante: estrangeiro, com passaporte e e-mail.
  await ficha.getByRole('button', { name: 'Adicionar acompanhante' }).click();
  const companion = ficha.getByRole('region', { name: 'Acompanhante 1' });
  await companion.getByLabel('Nome completo').fill('Tomás Ferreyra');
  await companion.getByLabel('Data de nascimento').fill('1989-02-03');
  await companion.getByLabel('Gênero').selectOption('HOMEM');
  await companion.getByLabel('Nacionalidade', { exact: true }).selectOption('AR');
  await companion.getByLabel('Documento', { exact: true }).selectOption('PASSAPORTE');
  await companion.getByLabel('Número do documento').fill('AAB123456');
  await companion.getByLabel('E-mail', { exact: true }).fill('tomas.ferreyra@example.com');
  await companion.getByLabel('País de residência').selectOption('AR');
  await expect(ficha.getByRole('button', { name: 'Adicionar acompanhante' })).toHaveCount(0);
  await expectMobileFriendly(guest);

  await ficha.getByRole('checkbox', { name: /^Autorizo/ }).check();
  await ficha.getByRole('button', { name: 'Enviar ficha' }).click();
  await expect(guest.getByText('Ficha enviada. Obrigado!')).toBeVisible();
  await expect(guest.getByText('Recebido, obrigado!')).toBeVisible();

  // De volta à recepção: as duas fichas completas, a foto no principal e "Informado".
  await desk.reload();
  const guests = desk.locator('[data-field="reservation-guest"]');
  await expect(guests).toHaveCount(2);
  for (const item of await guests.all()) {
    await expect(item.locator('[data-field="ficha-status"]')).toHaveText('Ficha completa');
  }
  const primary = guests.filter({ hasText: 'Principal' });
  await expect(primary.locator('[data-field="guest-sensitive"] summary')).toContainText(
    'Informado',
  );
  await expect(primary.locator('[data-field="guest-sensitive"] summary')).not.toContainText(
    'Não informado',
  );
  await expect(primary.locator('[data-field="guest-documents"] summary')).toContainText(
    '1 arquivo',
  );
  await expect(guests.filter({ hasText: 'Tomás Ferreyra' })).toHaveCount(1);
  await expectMobileFriendly(desk, {
    controls: '[data-field="reservation-guest"] button:visible',
  });
});
