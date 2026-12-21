import { randomUUID } from 'node:crypto';

import { hashPassword } from 'better-auth/crypto';
import { type Browser, expect, type Page, test } from '@playwright/test';
import pg from 'pg';

import { e2eOwnerUrl } from './support/db-urls';
import { resetAuthRateLimits } from './support/rate-limits';
import { seedOwner } from './support/map-seed';

/**
 * Tela "Pagamentos" (conexão do Mercado Pago). O servidor do E2E roda com `MP_FAKE=1` e sem
 * app OAuth: "Conectar Mercado Pago" passa pelas rotas de verdade (/api/mp/connect e
 * /api/mp/callback), e o MP falso faz o papel do Mercado Pago, com uma conta de teste.
 */
const SLUG = 'pousada-pix-azul';
const OWNER = { name: 'Clara Nunes', email: 'clara@pixazul.com.br', password: 'senha-forte-123' };
const MANAGER = {
  name: 'Otávio Reis',
  email: 'otavio@pixazul.com.br',
  password: 'senha-forte-123',
};

let db: pg.Client;
let tenantId: string;

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  db = new pg.Client(e2eOwnerUrl());
  await db.connect();
  ({ tenantId } = await seedOwner(db, { slug: SLUG, hotelName: 'Pousada Pix Azul', ...OWNER }));
  const userId = randomUUID();
  await db.query(
    `insert into "user" (id, name, email, email_verified, updated_at) values ($1, $2, $3, true, now())`,
    [userId, MANAGER.name, MANAGER.email],
  );
  await db.query(
    `insert into account (id, account_id, provider_id, user_id, password, updated_at)
     values ($1, $2, 'credential', $2, $3, now())`,
    [randomUUID(), userId, await hashPassword(MANAGER.password)],
  );
  await db.query(
    `insert into member (id, organization_id, user_id, role, created_at)
     values ($1, $2, $3, 'manager', now())`,
    [randomUUID(), tenantId, userId],
  );
});

test.beforeEach(async () => {
  await resetAuthRateLimits(db);
});

test.afterAll(async () => {
  await db?.end();
});

async function signIn(
  browser: Browser,
  baseURL: string | undefined,
  who: { email: string; password: string },
): Promise<Page> {
  const ctx = await browser.newContext({ baseURL, storageState: undefined });
  const page = await ctx.newPage();
  await page.goto('/entrar');
  await page.getByLabel('E-mail').fill(who.email);
  await page.getByLabel('Senha').fill(who.password);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page).toHaveURL(new RegExp(`/${SLUG}$`));
  return page;
}

test('o dono vê Pagamentos no menu, conecta o Mercado Pago (conta de teste) e desconecta', async ({
  browser,
  baseURL,
}) => {
  const page = await signIn(browser, baseURL, OWNER);
  await page.getByRole('link', { name: 'Pagamentos' }).first().click();
  await expect(page).toHaveURL(new RegExp(`/${SLUG}/configuracoes/pagamentos$`));
  await expect(page.getByRole('heading', { name: 'Pagamentos', level: 1 })).toBeVisible();
  await expect(page.getByText('Não conectado')).toBeVisible();

  await page.getByRole('link', { name: 'Conectar Mercado Pago' }).click();
  await expect(page).toHaveURL(`${baseURL}/${SLUG}/configuracoes/pagamentos?conectado=1`);
  await expect(page.getByText('Conectado (conta de teste)')).toBeVisible();
  await expect(page.getByText('HOTEL_TESTE')).toBeVisible();

  // Nenhum token chega ao navegador.
  expect(await page.content()).not.toMatch(/FAKE-AT|FAKE-RT/);
  const { rows } = await db.query<{ access_token_enc: string }>(
    'select access_token_enc from mp_connection where tenant_id = $1',
    [tenantId],
  );
  expect(rows[0]!.access_token_enc).not.toMatch(/FAKE-AT/);

  await page.getByRole('button', { name: 'Desconectar' }).click();
  await page.getByRole('button', { name: 'Sim, desconectar' }).click();
  await expect(page.getByText('Não conectado')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Conectar Mercado Pago' })).toBeVisible();
  await page.context().close();
});

test('o gerente vê o status, mas não os botões de conectar ou desconectar', async ({
  browser,
  baseURL,
}) => {
  const page = await signIn(browser, baseURL, MANAGER);
  await page.goto(`/${SLUG}/configuracoes/pagamentos`);
  await expect(page.getByRole('heading', { name: 'Pagamentos', level: 1 })).toBeVisible();
  await expect(
    page.getByText('Só o dono do hotel pode conectar ou desconectar o Mercado Pago.'),
  ).toBeVisible();
  await expect(page.getByRole('link', { name: /Conectar Mercado Pago/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Usar conta de teste|Desconectar/ })).toHaveCount(
    0,
  );
  // E a rota de conexão também recusa o gerente.
  const res = await page.request.get(`/api/mp/connect?slug=${SLUG}`, { maxRedirects: 0 });
  expect(res.status()).toBe(403);
  await page.context().close();
});
