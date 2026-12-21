import { spawnSync } from 'node:child_process';
import path from 'node:path';

import { expect, type Page, test } from '@playwright/test';
import pg from 'pg';

import { createRoomAsOwner, createRoomTypeAsOwner } from '../setup/factories';
import { e2eAppUrl, e2eOwnerUrl } from './support/db-urls';
import { seedOwner } from './support/map-seed';
import { resetAuthRateLimits } from './support/rate-limits';

/**
 * Assinatura do hotel (Fase 6A, D3): do cadastro ao pagamento. O servidor do E2E roda com
 * `MP_FAKE=1`, então a página "Assinatura" está no modo automático (Pix da plataforma falso).
 * O job diário e a aprovação do pagamento rodam em `support/billing-helper.ts`, num processo à
 * parte, no mesmo banco: o webhook do Mercado Pago não existe aqui. Esse processo recebe as
 * mesmas conexões do servidor (as variáveis em `runHelper`).
 */
const HELPER = path.resolve(__dirname, 'support/billing-helper.ts');

/**
 * O Playwright não carrega o cliente do Prisma: o job e a aprovação rodam num processo à parte
 * (`support/billing-helper.ts`), com as conexões do banco do E2E, e respondem em JSON.
 */
function runHelper(...args: string[]): Record<string, unknown> {
  const result = spawnSync(process.execPath, ['--import', 'tsx', HELPER, ...args], {
    env: {
      ...process.env,
      DATABASE_URL: e2eAppUrl(),
      DATABASE_URL_OWNER: e2eOwnerUrl(),
      MP_FAKE: '1',
      APP_URL: 'http://localhost:3100',
      NODE_ENV: 'test',
    },
    encoding: 'utf8',
    timeout: 60_000,
  });
  expect(result.status, `helper ${args.join(' ')}: ${result.stderr}`).toBe(0);
  return JSON.parse(result.stdout.trim().split('\n').pop()!) as Record<string, unknown>;
}

const OWNER = {
  name: 'Beatriz Quintela',
  email: 'beatriz@pousadamaresia.com.br',
  password: 'senha-forte-123',
  hotel: 'Pousada Maresia',
};
const SLUG = 'pousada-maresia';
const RESTRICTED_SLUG = 'pousada-restrita';
// CNPJ com dígitos verificadores válidos (o mesmo dos testes de integração).
const CNPJ = '11.222.333/0001-81';

let db: pg.Client;

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  db = new pg.Client(e2eOwnerUrl());
  await db.connect();
});

test.afterAll(async () => {
  await db?.end();
});

test.beforeEach(async () => {
  await resetAuthRateLimits(db);
  await db.query(`delete from rate_limit_hit where key like 'booking:create:ip:%'`);
});

/** Sem rolagem horizontal e, nos controles da página, alvos de toque de 44px. */
async function expectMobileFriendly(page: Page, opts: { controls?: boolean } = {}) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, 'rolagem horizontal').toBeLessThanOrEqual(0);
  if (opts.controls === false) return;
  // Os rádios dos planos ficam ocultos (sr-only): o alvo é o rótulo, não o input.
  const controls = page.locator(
    'main input:not([type=hidden]):not([type=radio]):not([type=checkbox]):visible, main select:visible, main button:visible',
  );
  const count = await controls.count();
  expect(count).toBeGreaterThan(0);
  for (let i = 0; i < count; i++) {
    const box = await controls.nth(i).boundingBox();
    expect(box, `controle ${i} sem caixa`).not.toBeNull();
    expect(box!.height, `controle ${i} com menos de 44px`).toBeGreaterThanOrEqual(44);
  }
}

test('do cadastro ao pagamento: teste vencido, faixa, Pix da assinatura e ativação', async ({
  page,
}) => {
  test.setTimeout(120_000);

  // Cadastro com o aceite dos termos.
  await page.goto('/cadastro');
  await page.getByLabel('Seu nome').fill(OWNER.name);
  await page.getByLabel('E-mail').fill(OWNER.email);
  await page.getByLabel('Senha').fill(OWNER.password);
  await page.getByLabel('Nome da pousada').fill(OWNER.hotel);
  await page.getByRole('checkbox', { name: /Li e aceito/ }).check();
  await page.getByRole('button', { name: 'Criar minha conta' }).click();
  await expect(page).toHaveURL(new RegExp(`/${SLUG}$`));

  // "Primeiros passos": nada feito ainda.
  const steps = page.getByRole('region', { name: 'Primeiros passos' });
  await expect(steps).toBeVisible();
  await expect(steps).toContainText('0 de 4');

  const { rows } = await db.query<{ id: string }>(`select id from tenant where slug = $1`, [SLUG]);
  const tenantId = rows[0]!.id;

  // Tipo com preço e um quarto: o item "Quartos e tarifas" marca.
  const type = await createRoomTypeAsOwner(db, tenantId, { name: 'Standard', basePrice: 25000 });
  await createRoomAsOwner(db, tenantId, type.id, { name: 'Quarto 101' });
  await page.reload();
  await expect(steps).toContainText('1 de 4');
  await expect(steps.getByRole('link', { name: /Quartos e tarifas/ })).toContainText('Feito');

  // Chave Pix do hotel: o item "Recebimento" marca.
  await db.query(
    `insert into tenant_settings (tenant_id, pix_key, pix_key_type, pix_holder_name, updated_at)
     values ($1, 'reservas@pousadamaresia.com.br', 'EMAIL', 'Pousada Maresia Ltda', now())
     on conflict (tenant_id) do update
       set pix_key = excluded.pix_key, pix_key_type = excluded.pix_key_type,
           pix_holder_name = excluded.pix_holder_name`,
    [tenantId],
  );
  await page.reload();
  await expect(steps).toContainText('2 de 4');
  await expect(steps.getByRole('link', { name: /Recebimento/ })).toContainText('Feito');
  await expect(page.getByTestId('billing-banner')).toHaveCount(0);

  // O teste terminou há 2 dias: o job diário passa o hotel para "venceu".
  await db.query(`update tenant set trial_ends_at = now() - interval '2 days' where id = $1`, [
    tenantId,
  ]);
  const tick = runHelper('tick');
  expect(tick.changed).toBeGreaterThanOrEqual(1);
  const status = await db.query<{ status: string }>(`select status from tenant where id = $1`, [
    tenantId,
  ]);
  expect(status.rows[0]!.status).toBe('PAST_DUE');

  await page.reload();
  const banner = page.getByTestId('billing-banner');
  await expect(banner).toContainText('Sua assinatura venceu');

  // Assinatura: informa o CNPJ e gera o Pix (MP falso).
  await banner.getByRole('link', { name: /Pagar/ }).click();
  await expect(page).toHaveURL(new RegExp(`/${SLUG}/assinatura$`));
  await expect(page.getByRole('heading', { level: 1, name: 'Assinatura' })).toBeVisible();
  await expect(page.getByTestId('subscription-status')).toContainText('Venceu em');
  const doc = page.getByRole('form', { name: 'Documento do responsável pela cobrança' });
  await doc.getByLabel('CPF ou CNPJ do responsável pela cobrança').fill(CNPJ);
  await doc.getByRole('button', { name: 'Salvar documento' }).click();
  await expect(page.getByText(/Documento do responsável: .* salvo\./)).toBeVisible();
  await page.getByRole('button', { name: 'Gerar Pix' }).click();
  await expect(page.getByTestId('pix-qr')).toBeVisible();

  // O pagamento cai: aprovação direta (no lugar do webhook do Mercado Pago).
  const charge = await db.query<{ id: string }>(
    `select id from subscription_payment where tenant_id = $1 and status = 'PENDING'`,
    [tenantId],
  );
  expect(charge.rows).toHaveLength(1);
  const approved = runHelper('approve', tenantId, charge.rows[0]!.id);
  expect(approved.outcome).toBe('APPROVED');

  await page.goto(`/${SLUG}/assinatura`);
  await expect(page.getByTestId('subscription-status')).toContainText(/Ativa até \d{2}\/\d{2}/);
  await page.goto(`/${SLUG}`);
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Hoje');
  await expect(page.getByTestId('billing-banner')).toHaveCount(0);

  // Celular: a página Assinatura sem rolagem horizontal e com alvos de 44px.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/${SLUG}/assinatura`);
  await expect(page.getByRole('heading', { level: 1, name: 'Assinatura' })).toBeVisible();
  await expectMobileFriendly(page);
});

test('hotel com a assinatura restrita: a vitrine fica no ar, sem reservas novas', async ({
  page,
}) => {
  const { tenantId } = await seedOwner(db, {
    slug: RESTRICTED_SLUG,
    hotelName: 'Pousada Restrita',
    name: 'Caio Mendes',
    email: 'caio@pousadarestrita.com.br',
    password: 'senha-forte-123',
  });
  await db.query(
    `insert into tenant_settings (tenant_id, public_booking_enabled, pix_key, pix_key_type,
                                  pix_holder_name, whatsapp_contact, updated_at)
     values ($1, true, 'reservas@pousadarestrita.com.br', 'EMAIL', 'Pousada Ltda',
             '+5511999990000', now())`,
    [tenantId],
  );
  await db.query(`update tenant set status = 'RESTRICTED' where id = $1`, [tenantId]);

  await page.goto(`/reservar/${RESTRICTED_SLUG}`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Pousada Restrita');
  await expect(page.getByText('Reservas indisponíveis no momento')).toBeVisible();
  await expect(page.getByRole('search', { name: 'Buscar quartos' })).toHaveCount(0);
});

test('landing no celular: sem rolagem horizontal', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await expectMobileFriendly(page, { controls: false });
});
