import { expect, test } from '@playwright/test';
import pg from 'pg';

import { e2eOwnerUrl } from './support/db-urls';
import { resetAuthRateLimitsStandalone } from './support/rate-limits';

// O banco phzm_e2e é recriado a cada execução (globalSetup), então slug e e-mail fixos.
const OWNER = {
  name: 'Helena Brandão',
  email: 'helena@pousadadolago.com.br',
  oldPassword: 'senha-antiga-123',
  newPassword: 'senha-nova-456',
  hotel: 'Pousada do Lago Azul',
  slug: 'pousada-do-lago-azul',
};

/**
 * Esqueci minha senha de ponta a ponta. O servidor do E2E manda e-mail pelo console
 * (`EMAIL_CONSOLE=1`), que fica em outro processo: o token é lido na tabela `verification` do
 * Better Auth (identificador `reset-password:<token>`), como o convite é inserido direto no banco.
 */
test('esqueci minha senha: pede o link, redefine e entra com a senha nova', async ({
  page,
  browser,
  baseURL,
}) => {
  await resetAuthRateLimitsStandalone();

  // Conta criada pela tela de cadastro, num contexto separado.
  const ctx = await browser.newContext({ baseURL });
  const signup = await ctx.newPage();
  await signup.goto('/cadastro');
  await signup.getByLabel('Seu nome').fill(OWNER.name);
  await signup.getByLabel('E-mail').fill(OWNER.email);
  await signup.getByLabel('Senha').fill(OWNER.oldPassword);
  await signup.getByLabel('Nome da pousada').fill(OWNER.hotel);
  await signup.getByRole('checkbox', { name: /Li e aceito/ }).check();
  await signup.getByRole('button', { name: 'Criar minha conta' }).click();
  await expect(signup).toHaveURL(new RegExp(`/${OWNER.slug}$`));
  await ctx.close();

  await page.goto('/entrar');
  await page.getByRole('link', { name: 'Esqueci minha senha' }).click();
  await expect(page).toHaveURL(/\/esqueci-senha$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Esqueci minha senha');

  await page.getByLabel('E-mail').fill(OWNER.email);
  await page.getByRole('button', { name: 'Enviar link' }).click();
  await expect(page.getByText('Se houver conta com esse e-mail, enviamos um link.')).toBeVisible();

  const db = new pg.Client(e2eOwnerUrl());
  await db.connect();
  let token: string;
  try {
    const { rows } = await db.query<{ identifier: string }>(
      `select v.identifier from verification v join "user" u on u.id = v.value
        where u.email = $1 and v.identifier like 'reset-password:%'
        order by v.created_at desc limit 1`,
      [OWNER.email],
    );
    const identifier = rows[0]?.identifier;
    if (!identifier) throw new Error('token de redefinição não encontrado');
    token = identifier.slice('reset-password:'.length);
  } finally {
    await db.end();
  }

  await page.goto(`/redefinir-senha?token=${encodeURIComponent(token)}`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Crie uma senha nova');

  // Senha curta: erro no campo, em português.
  await page.getByLabel('Senha nova').fill('123456789');
  await page.getByRole('button', { name: 'Salvar senha nova' }).click();
  await expect(page.getByText('A senha precisa ter de 10 a 128 caracteres.')).toBeVisible();

  await page.getByLabel('Senha nova').fill(OWNER.newPassword);
  await page.getByRole('button', { name: 'Salvar senha nova' }).click();
  await expect(page).toHaveURL(/\/entrar\?senha=redefinida$/);
  await expect(page.getByText('Senha nova salva. Entre com ela.')).toBeVisible();

  await page.getByLabel('E-mail').fill(OWNER.email);
  await page.getByLabel('Senha', { exact: true }).fill(OWNER.newPassword);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page).toHaveURL(new RegExp(`/${OWNER.slug}$`));

  // O mesmo link outra vez não vale (Review Focus 4).
  await page.goto(`/redefinir-senha?token=${encodeURIComponent(token)}`);
  await page.getByLabel('Senha nova').fill('mais-uma-senha-789');
  await page.getByRole('button', { name: 'Salvar senha nova' }).click();
  await expect(page.getByText('Este link não vale mais. Peça outro.')).toBeVisible();
});
