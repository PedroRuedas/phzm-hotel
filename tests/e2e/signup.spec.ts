import { expect, test } from '@playwright/test';

import { resetAuthRateLimitsStandalone } from './support/rate-limits';

// O banco phzm_e2e é recriado a cada execução (globalSetup), então slug e e-mail fixos.
const OWNER = {
  name: 'Marina Duarte',
  email: 'marina@aguaviva.com.br',
  password: 'senha-forte-123',
  hotel: 'Pousada Água Viva',
};

test.describe.configure({ mode: 'serial' });

test.beforeEach(async () => {
  await resetAuthRateLimitsStandalone();
});

test('cadastro cria o hotel, entra e mostra o shell responsivo', async ({ page }) => {
  await page.goto('/cadastro');
  await expect(page).toHaveTitle(/Criar conta · Phzm Hotel/);

  // Erros de campo em português antes de enviar dados válidos.
  await page.getByRole('button', { name: 'Criar minha conta' }).click();
  await expect(page.getByText('Informe seu nome')).toBeVisible();

  await page.getByLabel('Seu nome').fill(OWNER.name);
  await page.getByLabel('E-mail').fill(OWNER.email);
  await page.getByLabel('Senha').fill(OWNER.password);
  await page.getByLabel('Nome da pousada').fill(OWNER.hotel);
  await page.getByRole('checkbox', { name: /Li e aceito/ }).check();
  // Prévia do endereço gerada ao vivo a partir do nome.
  await expect(page.getByText('phzm.com.br/pousada-agua-viva')).toBeVisible();
  await page.getByRole('button', { name: 'Criar minha conta' }).click();

  await expect(page).toHaveURL(/\/pousada-agua-viva$/);
  await expect(page).toHaveTitle(/Pousada Água Viva/);
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Hoje');
  await expect(page.getByText('Pousada Água Viva').first()).toBeVisible();
  await expect(page.getByText('30 dias de teste')).toBeVisible();

  // Desktop: lateral visível, barra inferior oculta.
  const sidebar = page.getByRole('navigation', { name: 'Navegação principal' });
  const bottomBar = page.getByRole('navigation', { name: 'Navegação rápida' });
  await expect(sidebar).toBeVisible();
  await expect(bottomBar).toBeHidden();

  // Mobile: barra inferior visível, lateral oculta.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(bottomBar).toBeVisible();
  await expect(sidebar).toBeHidden();
  await expect(bottomBar.getByRole('link', { name: 'Hoje' })).toBeVisible();
});

test('cadastro repetido mostra erro de e-mail em português', async ({ page }) => {
  await page.goto('/cadastro');
  await page.getByLabel('Seu nome').fill('Outra Pessoa');
  await page.getByLabel('E-mail').fill(OWNER.email);
  await page.getByLabel('Senha').fill(OWNER.password);
  await page.getByLabel('Nome da pousada').fill('Pousada Outra');
  await page.getByRole('checkbox', { name: /Li e aceito/ }).check();
  await page.getByRole('button', { name: 'Criar minha conta' }).click();
  await expect(page.getByText('E-mail já cadastrado')).toBeVisible();
});

test('entrar leva ao hotel; sem sessão o hotel redireciona para /entrar', async ({ page }) => {
  await page.goto('/pousada-agua-viva');
  await expect(page).toHaveURL('/entrar?next=%2Fpousada-agua-viva');

  await page.getByLabel('E-mail').fill(OWNER.email);
  await page.getByLabel('Senha').fill(OWNER.password);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page).toHaveURL(/\/pousada-agua-viva$/);

  await page.getByRole('link', { name: 'Equipe', exact: true }).first().click();
  await expect(page).toHaveURL(/\/pousada-agua-viva\/equipe$/);
  await expect(page.getByRole('cell', { name: OWNER.email })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Enviar convite' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Convites pendentes' })).toBeVisible();
});

test('aviso de conta criada quando o login automático falha', async ({ page }) => {
  await page.goto('/entrar?conta-criada=1');
  await expect(page.getByRole('status')).toContainText('Sua conta foi criada');
});
