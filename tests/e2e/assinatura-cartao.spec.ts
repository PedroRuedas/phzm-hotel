import { spawnSync } from 'node:child_process';
import path from 'node:path';

import { expect, type Page, test } from '@playwright/test';
import pg from 'pg';

import { E2E_APP_PORT, e2eAppUrl, e2eOwnerUrl } from './support/db-urls';
import { resetAuthRateLimits } from './support/rate-limits';

/**
 * Cartão recorrente (Fase 6B, spec §5.1 e §7): da ativação ao cancelamento. O servidor do E2E
 * roda com `MP_FAKE=1` e `MP_PLATFORM_CARD_ENABLED=1`: o `FakeMp` do processo devolve como
 * `init_point` o próprio `back_url` (a volta do checkout é imediata) e autoriza o preapproval no
 * primeiro `getPreapproval` (o sync da volta lê `authorized`). A cobrança aprovada roda em
 * `support/billing-helper.ts` (`card-charge`), num processo à parte, no mesmo banco: o webhook de
 * `authorized_payment` não existe aqui.
 */
const HELPER = path.resolve(__dirname, 'support/billing-helper.ts');

function runHelper(...args: string[]): Record<string, unknown> {
  const result = spawnSync(process.execPath, ['--import', 'tsx', HELPER, ...args], {
    env: {
      ...process.env,
      DATABASE_URL: e2eAppUrl(),
      DATABASE_URL_OWNER: e2eOwnerUrl(),
      MP_FAKE: '1',
      APP_URL: `http://localhost:${E2E_APP_PORT}`,
      NODE_ENV: 'test',
    },
    encoding: 'utf8',
    timeout: 60_000,
  });
  expect(result.status, `helper ${args.join(' ')}: ${result.stderr}`).toBe(0);
  return JSON.parse(result.stdout.trim().split('\n').pop()!) as Record<string, unknown>;
}

// O banco phzm_e2e é recriado a cada execução (globalSetup), então slug e e-mail fixos.
const OWNER = {
  name: 'Helena Prates',
  email: 'helena@pousadaaurora.com.br',
  password: 'senha-forte-456',
  hotel: 'Pousada Aurora',
};
const SLUG = 'pousada-aurora';
// CNPJ com dígitos verificadores válidos (o mesmo dos testes de integração).
const CNPJ = '11.222.333/0001-81';
const TIMEZONE = 'America/Sao_Paulo';

let db: pg.Client;

test.beforeAll(async () => {
  db = new pg.Client(e2eOwnerUrl());
  await db.connect();
});

test.afterAll(async () => {
  await db?.end();
});

test.beforeEach(async () => {
  await resetAuthRateLimits(db);
});

/** Sem rolagem horizontal e, nos controles da página, alvos de toque de 44px. */
async function expectMobileFriendly(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, 'rolagem horizontal').toBeLessThanOrEqual(0);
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

/** DD/MM no fuso do hotel, como a linha "Ativa até" da página. */
function dayMonth(iso: string): string {
  return new Date(iso).toLocaleDateString('pt-BR', {
    timeZone: TIMEZONE,
    day: '2-digit',
    month: '2-digit',
  });
}

test('cartão recorrente do início ao cancelamento', async ({ page }) => {
  test.setTimeout(120_000);

  // 1. Cadastro com o aceite dos termos.
  await page.goto('/cadastro');
  await page.getByLabel('Seu nome').fill(OWNER.name);
  await page.getByLabel('E-mail').fill(OWNER.email);
  await page.getByLabel('Senha').fill(OWNER.password);
  await page.getByLabel('Nome da pousada').fill(OWNER.hotel);
  await page.getByRole('checkbox', { name: /Li e aceito/ }).check();
  await page.getByRole('button', { name: 'Criar minha conta' }).click();
  await expect(page).toHaveURL(new RegExp(`/${SLUG}$`));

  const { rows } = await db.query<{ id: string }>(`select id from tenant where slug = $1`, [SLUG]);
  const tenantId = rows[0]!.id;

  // Assinatura: salva o CNPJ do responsável pela cobrança.
  await page.goto(`/${SLUG}/assinatura`);
  await expect(page.getByRole('heading', { level: 1, name: 'Assinatura' })).toBeVisible();
  await expect(page.getByTestId('subscription-status')).toContainText('Em teste até');
  const doc = page.getByRole('form', { name: 'Documento do responsável pela cobrança' });
  await doc.getByLabel('CPF ou CNPJ do responsável pela cobrança').fill(CNPJ);
  await doc.getByRole('button', { name: 'Salvar documento' }).click();
  await expect(page.getByText(/Documento do responsável: .* salvo\./)).toBeVisible();

  // 2. Ativar no Mercado Pago: o e-mail vem do login e a volta do checkout é imediata.
  const start = page.getByTestId('card-start');
  await expect(start.getByLabel('E-mail da sua conta Mercado Pago')).toHaveValue(OWNER.email);
  await start.getByRole('button', { name: 'Ativar no Mercado Pago' }).click();

  // 3. A volta sincroniza uma vez (o fake autoriza), tira o `?cartao=retorno` e atualiza.
  const authorized = page.getByTestId('card-authorized');
  await expect(authorized).toContainText('Cobrança automática ativa');
  await expect(page).toHaveURL(new RegExp(`/${SLUG}/assinatura$`));
  await expect(page.getByTestId('pix-hidden')).toContainText('Cobrança automática no cartão.');
  await expect(page.getByRole('button', { name: 'Gerar Pix' })).toHaveCount(0);
  const card = await db.query<{ status: string }>(
    `select status from card_preapproval where tenant_id = $1`,
    [tenantId],
  );
  expect(card.rows.map((r) => r.status)).toEqual(['AUTHORIZED']);

  // 4. A primeira cobrança do cartão é aprovada (no lugar do webhook): o período é creditado.
  const charged = runHelper('card-charge', tenantId);
  const periodEnd = String(charged.periodEnd);
  await page.reload();
  await expect(page.getByTestId('subscription-status')).toContainText(
    `Ativa até ${dayMonth(periodEnd)}`,
  );
  await expect(authorized).toContainText('Cobrança automática ativa');

  // 5. Cancelar a cobrança automática: confirma e o Pix volta. O período pago continua.
  await authorized.getByRole('button', { name: 'Cancelar cobrança automática' }).click();
  const confirm = page.getByRole('alertdialog');
  await expect(confirm).toContainText(
    `Cancelar a cobrança automática? Você continua com acesso até ${new Date(
      periodEnd,
    ).toLocaleDateString('pt-BR', { timeZone: TIMEZONE })}.`,
  );
  await confirm.getByRole('button', { name: 'Sim, cancelar' }).click();
  await expect(page.getByRole('button', { name: 'Gerar Pix' })).toBeVisible();
  await expect(authorized).toHaveCount(0);
  await expect(page.getByTestId('pix-hidden')).toHaveCount(0);
  await expect(page.getByTestId('card-start')).toBeVisible();
  await expect(page.getByTestId('subscription-status')).toContainText(
    `Ativa até ${dayMonth(periodEnd)}`,
  );
  const after = await db.query<{ status: string; current_period_end: Date }>(
    `select c.status, s.current_period_end
       from card_preapproval c join subscription s on s.tenant_id = c.tenant_id
      where c.tenant_id = $1`,
    [tenantId],
  );
  expect(after.rows).toHaveLength(1);
  expect(after.rows[0]!.status).toBe('CANCELLED');
  expect(after.rows[0]!.current_period_end.toISOString()).toBe(periodEnd);

  // 6. Celular: a página Assinatura sem rolagem horizontal e com alvos de 44px.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/${SLUG}/assinatura`);
  await expect(page.getByRole('heading', { level: 1, name: 'Assinatura' })).toBeVisible();
  await expectMobileFriendly(page);
});
