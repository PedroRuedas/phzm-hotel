import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

import { type Browser, type BrowserContext, expect, type Page, test } from '@playwright/test';
import pg from 'pg';

import {
  E2E_APP_PORT,
  E2E_PAYMENTS_KEY,
  E2E_WA_SECRET,
  e2eAppUrl,
  e2eOwnerUrl,
} from './support/db-urls';
import { addDays, seedOwner, seedRooms, todayInSaoPaulo, type MapSeed } from './support/map-seed';
import { expectMobileFriendly } from './support/mobile';
import { resetAuthRateLimits } from './support/rate-limits';

/**
 * Mensagens ao hóspede (Fase 5B, Tarefa 17), no celular (390×844). O servidor do E2E roda com
 * `WHATSAPP_FAKE=1`: a confirmação do sinal enfileira o aviso por WhatsApp; o job
 * `messages.send` roda em `support/integrations-helper.ts` (processo à parte, com o WhatsApp
 * falso dele) e o "entregue" chega pelo webhook assinado com o segredo do E2E, como a Meta
 * mandaria. Depois, Configurações → Mensagens salva o lembrete.
 */
const SLUG = 'pousada-mensagens-mar';
const HOTEL = 'Pousada Mensagens do Mar';
const PASSWORD = 'senha-forte-123';
const OWNER = { name: 'Lívia Prado', email: 'livia@mensagensmar.com.br' };
const MOBILE = { width: 390, height: 844 };
const STATE = path.join(os.tmpdir(), `phzm-e2e-mensagens-dono-${process.pid}.json`);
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
});

test.afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.close();
});

/**
 * O Playwright não carrega o cliente do Prisma: o job e a assinatura do webhook rodam num
 * processo à parte, com as conexões do banco do E2E e o mesmo ambiente falso do servidor.
 */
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
      WHATSAPP_FAKE: '1',
      WHATSAPP_APP_SECRET: E2E_WA_SECRET,
      WHATSAPP_PHONE_NUMBER_ID: '',
      WHATSAPP_ACCESS_TOKEN: '',
      WHATSAPP_VERIFY_TOKEN: '',
      E2E_WA_SECRET,
      NODE_ENV: 'test',
    },
    encoding: 'utf8',
    timeout: 60_000,
  });
  expect(result.status, `helper ${args.join(' ')}: ${result.stderr}`).toBe(0);
  return JSON.parse(result.stdout.trim().split('\n').pop()!) as Record<string, unknown>;
}

/** Página no celular com a sessão do dono (login de verdade na primeira vez). */
async function open(browser: Browser, baseURL: string | undefined): Promise<Page> {
  const base = { baseURL, locale: 'pt-BR', timezoneId: 'America/Sao_Paulo', viewport: MOBILE };
  if (!signedIn) {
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
  const ctx = await browser.newContext({ ...base, storageState: STATE });
  contexts.push(ctx);
  return ctx.newPage();
}

test('confirmação pelo WhatsApp: na fila, enviada pelo job e entregue pelo webhook', async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000);
  const page = await open(browser, baseURL);
  const de = addDays(today, 20);

  // Reserva de balcão aguardando o sinal, com WhatsApp e a autorização marcada.
  await page.goto(
    `/${SLUG}/reservas/nova?quarto=${seed.rooms.r101}&de=${de}&ate=${addDays(de, 2)}`,
  );
  const form = page.getByRole('form', { name: 'Nova reserva' });
  await form.getByLabel('Nome do hóspede').fill('Marina Teles');
  await form.getByLabel('WhatsApp (opcional)').fill('(11) 98765-4321');
  await form.getByLabel('O hóspede autorizou avisos pelo WhatsApp').check();
  await form.getByLabel('Aguardar sinal (segura o quarto por 24 horas)').check();
  await form.getByRole('button', { name: 'Criar reserva' }).click();
  await page.waitForURL(new RegExp(`/${SLUG}/reservas/[A-Z0-9]{6}$`));
  const code = new URL(page.url()).pathname.split('/').at(-1)!;

  const card = page.getByRole('region', { name: 'Mensagens', exact: true });
  await expect(card).toContainText('Autorizou WhatsApp em');
  await expect(card).toContainText('Nenhum aviso enviado ainda.');

  // Confirmar o sinal enfileira a confirmação.
  await page.getByRole('button', { name: 'Confirmar recebimento do sinal' }).click();
  const dialog = page.getByRole('dialog', { name: 'Confirmar recebimento do sinal' });
  await dialog.getByRole('button', { name: 'Confirmar sinal' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('main header').getByText('Confirmada', { exact: true })).toBeVisible();
  await page.reload();
  const confirmation = card.locator('[data-field="message-item"]').filter({
    hasText: 'Confirmação',
  });
  await expect(confirmation).toHaveCount(1);
  await expect(confirmation).toContainText('WhatsApp');
  await expect(confirmation.locator('[data-field="message-status"]')).toHaveText('Na fila');

  // O job manda pelo WhatsApp falso: "Enviada".
  const run = runHelper('run-messages-send');
  expect(run.sent).toBeGreaterThanOrEqual(1);
  await page.reload();
  await expect(confirmation.locator('[data-field="message-status"]')).toHaveText('Enviada');

  // A Meta avisa "entregue" pelo webhook assinado.
  const { rows } = await db.query<{ provider_message_id: string }>(
    `select m.provider_message_id
       from message_log m join reservation r on r.id = m.reservation_id
      where r.tenant_id = $1 and r.code = $2 and m.channel = 'WHATSAPP'`,
    [tenantId, code],
  );
  expect(rows).toHaveLength(1);
  const wamid = rows[0]!.provider_message_id;
  expect(wamid).toMatch(/^wamid\.FAKE-/);
  const signed = runHelper('wa-status', wamid, 'delivered');
  const response = await page.request.post('/api/webhooks/whatsapp', {
    data: signed.body as string,
    headers: {
      'content-type': 'application/json',
      'x-hub-signature-256': signed.signature as string,
    },
  });
  expect(response.status()).toBe(200);
  await page.reload();
  await expect(confirmation.locator('[data-field="message-status"]')).toHaveText('Entregue');

  await expectMobileFriendly(page, {
    controls: '[data-field="reservation-guest"] button:visible',
  });
});

test('Configurações → Mensagens salva o lembrete de 2 dias antes', async ({ browser, baseURL }) => {
  const page = await open(browser, baseURL);
  await page.goto(`/${SLUG}/configuracoes/mensagens`);
  const form = page.getByRole('form', { name: 'Configurações das mensagens' });
  await form.getByLabel('Mandar o lembrete de chegada').check();
  await form.getByLabel('Quantos dias antes').fill('2');
  await form.getByRole('button', { name: 'Salvar mensagens' }).click();
  await expect(page.getByText('Mensagens salvas.')).toBeVisible();
  await page.reload();
  await expect(form.getByLabel('Quantos dias antes')).toHaveValue('2');
  await expectMobileFriendly(page);
});
