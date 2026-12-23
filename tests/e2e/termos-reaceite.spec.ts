import { expect, type Page, test } from '@playwright/test';
import pg from 'pg';

import { e2eOwnerUrl } from './support/db-urls';
import { resetAuthRateLimits } from './support/rate-limits';

/**
 * Reaceite dos termos (Fase 6B, Tarefa 11). O servidor do E2E roda com `TERMS_E2E_VERSION=1`: a
 * lista de versões ganha a `e2e`, vigente desde ontem, e o cadastro grava ela. Voltar o aceite do
 * hotel para a `2026-12-18` por SQL deixa o Dono pendente, sem depender da data real.
 */
// O banco phzm_e2e é recriado a cada execução (globalSetup), então slug e e-mail fixos.
const OWNER = {
  name: 'Lívia Moreira',
  email: 'livia@pousadadosventos.com.br',
  password: 'senha-forte-789',
  hotel: 'Pousada dos Ventos',
  slug: 'pousada-dos-ventos',
};

let db: pg.Client;

test.beforeAll(async () => {
  db = new pg.Client(e2eOwnerUrl());
  await db.connect();
});

test.afterAll(async () => {
  await db?.end();
});

async function makePending(): Promise<void> {
  await db.query(
    `update subscription set terms_version = '2026-12-18'
      where tenant_id = (select id from tenant where slug = $1)`,
    [OWNER.slug],
  );
}

/** Sem rolagem horizontal e, nos controles da página, alvos de toque de 44px. */
async function expectMobileFriendly(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, 'rolagem horizontal').toBeLessThanOrEqual(0);
  const controls = page.locator('main button:visible');
  const count = await controls.count();
  expect(count).toBeGreaterThan(0);
  for (let i = 0; i < count; i++) {
    const box = await controls.nth(i).boundingBox();
    expect(box, `controle ${i} sem caixa`).not.toBeNull();
    expect(box!.height, `controle ${i} com menos de 44px`).toBeGreaterThanOrEqual(44);
  }
}

test('reaceite dos termos: o Dono pendente cai na página, aceita e volta ao painel', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await resetAuthRateLimits(db);

  // 1. Cadastro: grava o aceite da versão e2e (a vigente no E2E).
  await page.goto('/cadastro');
  await page.getByLabel('Seu nome').fill(OWNER.name);
  await page.getByLabel('E-mail').fill(OWNER.email);
  await page.getByLabel('Senha').fill(OWNER.password);
  await page.getByLabel('Nome da pousada').fill(OWNER.hotel);
  await page.getByRole('checkbox', { name: /Li e aceito/ }).check();
  await page.getByRole('button', { name: 'Criar minha conta' }).click();
  await expect(page).toHaveURL(new RegExp(`/${OWNER.slug}$`));
  const signed = await db.query<{ terms_version: string }>(
    `select terms_version from subscription
      where tenant_id = (select id from tenant where slug = $1)`,
    [OWNER.slug],
  );
  expect(signed.rows[0]!.terms_version).toBe('e2e');

  // 2 e 3. Aceite antigo: abrir o Mapa leva à página de reaceite; "Li e aceito" volta ao painel.
  await makePending();
  await page.goto(`/${OWNER.slug}/mapa`);
  await expect(page).toHaveURL(new RegExp(`/${OWNER.slug}/termos-atualizados$`));
  await expect(page.getByRole('heading', { level: 1, name: 'Os termos mudaram' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Ler os Termos de uso' })).toBeVisible();
  await page.getByRole('button', { name: 'Li e aceito' }).click();
  await expect(page).toHaveURL(new RegExp(`/${OWNER.slug}$`));
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Hoje');

  // 4. Pendente de novo: a navegação pelo menu (no cliente) também leva à página.
  await makePending();
  const nav = page.getByRole('navigation', { name: 'Navegação principal' });
  await nav.getByRole('link', { name: 'Mapa', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/${OWNER.slug}/termos-atualizados$`));
  await nav.getByRole('link', { name: 'Reservas', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/${OWNER.slug}/termos-atualizados$`));

  // 5. Celular: a página sem rolagem horizontal e com alvos de 44px.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: 'Os termos mudaram' })).toBeVisible();
  await expectMobileFriendly(page);
});
