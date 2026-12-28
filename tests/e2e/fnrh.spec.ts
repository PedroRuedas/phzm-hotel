import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

import { type Browser, type BrowserContext, expect, type Page, test } from '@playwright/test';
import pg from 'pg';

import { E2E_APP_PORT, E2E_PAYMENTS_KEY, e2eAppUrl, e2eOwnerUrl } from './support/db-urls';
import { addDays, seedOwner, seedRooms, todayInSaoPaulo, type MapSeed } from './support/map-seed';
import { expectMobileFriendly } from './support/mobile';
import { resetAuthRateLimits } from './support/rate-limits';

/**
 * Ficha do governo (Fase 5B, Tarefa 23), no celular (390×844). O servidor do E2E roda com
 * `FNRH_FAKE=1`: o dono conecta a FNRH em Configurações; a reserva de balcão com a ficha
 * completa (preenchida pelo hóspede no pré-check-in) faz o check-in e o cartão mostra "Na fila";
 * o job `fnrh.submit` roda em `support/integrations-helper.ts` (processo à parte, com a FNRH
 * falsa dele) e, ao recarregar, o cartão mostra "Enviada".
 */
const SLUG = 'pousada-ficha-governo';
const HOTEL = 'Pousada Ficha do Governo';
const PASSWORD = 'senha-forte-123';
const OWNER = { name: 'Beatriz Lemos', email: 'beatriz@fichagoverno.com.br' };
const GUEST = { name: 'Rafael Moura', firstName: 'Rafael', cpf: '529.982.247-25' };
const MOBILE = { width: 390, height: 844 };
const STATE = path.join(os.tmpdir(), `phzm-e2e-fnrh-dono-${process.pid}.json`);
const HELPER = path.resolve(__dirname, 'support/integrations-helper.ts');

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

/** O job roda num processo à parte (o Playwright não carrega o cliente do Prisma). */
function runHelper(...args: string[]): Record<string, unknown> {
  const result = spawnSync(process.execPath, ['--import', 'tsx', HELPER, ...args], {
    env: {
      ...process.env,
      DATABASE_URL: e2eAppUrl(),
      DATABASE_URL_OWNER: e2eOwnerUrl(),
      BETTER_AUTH_SECRET: 'e2e-secret-e2e-secret-e2e-secret-0123456789',
      BETTER_AUTH_URL: `http://localhost:${E2E_APP_PORT}`,
      APP_URL: `http://localhost:${E2E_APP_PORT}`,
      PAYMENTS_ENCRYPTION_KEY: E2E_PAYMENTS_KEY,
      FNRH_FAKE: '1',
      FNRH_BASE_URL: '',
      NODE_ENV: 'test',
    },
    encoding: 'utf8',
    timeout: 60_000,
  });
  expect(result.status, `helper ${args.join(' ')}: ${result.stderr}`).toBe(0);
  return JSON.parse(result.stdout.trim().split('\n').pop()!) as Record<string, unknown>;
}

/** Página no celular: com a sessão do dono (login de verdade na primeira vez) ou sem sessão. */
async function open(
  browser: Browser,
  baseURL: string | undefined,
  { owner = true }: { owner?: boolean } = {},
): Promise<Page> {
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

test('dono conecta a FNRH; o check-in põe a ficha na fila e o job envia', async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(150_000);
  const page = await open(browser, baseURL);

  // Configurações → Ficha do governo.
  await page.goto(`/${SLUG}/configuracoes/fnrh`);
  await expect(page.getByRole('heading', { level: 1, name: 'Ficha do governo' })).toBeVisible();
  await expectMobileFriendly(page);
  const connect = page.getByRole('form', { name: 'Chave de acesso da FNRH' });
  await connect.getByLabel('Usuário').fill('usuario-da-api');
  await connect.getByLabel('Chave de acesso').fill('chave-super-secreta-123');
  await connect.getByLabel('CPF de quem responde pela ficha no hotel').fill(GUEST.cpf);
  await connect.getByRole('button', { name: 'Conectar' }).click();
  await expect(page.getByText('Ficha do governo conectada.')).toBeVisible();
  await expect(page.getByText('Conectado', { exact: true })).toBeVisible();
  await expectMobileFriendly(page);

  // Reserva de balcão para hoje.
  await page.goto(
    `/${SLUG}/reservas/nova?quarto=${seed.rooms.r101}&de=${today}&ate=${addDays(today, 1)}`,
  );
  const form = page.getByRole('form', { name: 'Nova reserva' });
  await form.getByLabel('Nome do hóspede').fill(GUEST.name);
  await form.getByRole('button', { name: 'Criar reserva' }).click();
  await page.waitForURL(new RegExp(`/${SLUG}/reservas/[A-Z0-9]{6}$`));

  // O hóspede completa a ficha pelo pré-check-in, no celular e sem login.
  const precheckin = page.locator('[data-field="precheckin"]');
  await precheckin.getByRole('button', { name: 'Gerar link do pré-check-in' }).click();
  const href = await precheckin.getByRole('link', { name: /\/pre-checkin\// }).getAttribute('href');
  expect(href).toMatch(/\/pre-checkin\/[A-Za-z0-9_-]{43}$/);
  const guest = await open(browser, baseURL, { owner: false });
  await guest.goto(href!);
  const ficha = guest.getByRole('form', { name: 'Ficha de hóspede' });
  await ficha.getByLabel('Nome completo').fill(GUEST.name);
  await ficha.getByLabel('Data de nascimento').fill('1988-07-14');
  await ficha.getByLabel('Gênero').selectOption('HOMEM');
  await ficha.getByLabel('Nacionalidade', { exact: true }).selectOption('BR');
  await ficha.getByLabel('CPF', { exact: true }).fill(GUEST.cpf);
  await ficha.getByLabel('WhatsApp ou telefone').fill('(11) 98765-4321');
  await ficha.getByLabel('E-mail', { exact: true }).fill('rafael.moura@example.com');
  await ficha.getByLabel('País de residência').selectOption('BR');
  await ficha.getByLabel('CEP', { exact: true }).fill('01310-100');
  await ficha.getByLabel('Rua', { exact: true }).fill('Avenida Paulista');
  await ficha.getByLabel('Número', { exact: true }).fill('1000');
  await ficha.getByLabel('Bairro').fill('Bela Vista');
  await ficha.getByLabel('Cidade', { exact: true }).fill('São Paulo');
  await ficha.getByRole('button', { name: 'São Paulo (SP)', exact: true }).click();
  await expect(ficha.getByLabel('Cidade', { exact: true })).toHaveValue('São Paulo (SP)');
  await ficha.getByLabel('Motivo da viagem').selectOption('LAZER_FERIAS');
  await ficha.getByLabel('Meio de transporte').selectOption('AUTOMOVEL');
  await ficha.getByRole('checkbox', { name: /Autorizo/ }).check();
  await ficha.getByRole('button', { name: 'Enviar ficha' }).click();
  await expect(guest.getByText('Recebido, obrigado!')).toBeVisible();

  // Check-in: o cartão FNRH mostra o hóspede na fila.
  await page.reload();
  await expect(page.locator('[data-field="ficha-status"]').first()).toHaveText('Ficha completa');
  await page.getByRole('button', { name: 'Fazer check-in' }).click();
  const checkIn = page.getByRole('dialog', { name: 'Fazer check-in' });
  await checkIn.getByRole('button', { name: 'Confirmar check-in' }).click();
  await expect(checkIn).toBeHidden();
  const card = page.getByRole('region', { name: 'Ficha no governo (FNRH)' });
  const status = card.locator('[data-field="fnrh-status"]').first();
  await expect(status).toHaveText('Na fila');
  await expect(card).toContainText(GUEST.firstName);
  await expectMobileFriendly(page);

  // O job envia; recarregando, a ficha está no governo.
  const result = runHelper('run-fnrh-submit');
  expect(result).toMatchObject({ sent: 1, failed: 0 });
  await page.reload();
  await expect(status).toHaveText('Enviada');
  await expect(card).toContainText('Último envio em');
  await expectMobileFriendly(page);
  const { rows } = await db.query<{ status: string; fnrh_reserva_id: string | null }>(
    `select s.status::text, r.fnrh_reserva_id from fnrh_submission s
       join reservation r on r.id = s.reservation_id
      where s.tenant_id = $1 and s.operation = 'REGISTER'`,
    [tenantId],
  );
  expect(rows).toEqual([{ status: 'SENT', fnrh_reserva_id: expect.any(String) }]);
});
