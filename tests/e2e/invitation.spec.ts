import { randomUUID } from 'node:crypto';

import { expect, test } from '@playwright/test';
import pg from 'pg';

import { e2eOwnerUrl } from './support/db-urls';
import { resetAuthRateLimitsStandalone } from './support/rate-limits';

/**
 * Convite aceito por quem ainda não tem conta. O convite é criado direto no banco:
 * sob `next start` (produção) o envio de e-mail exige Resend, então o formulário de
 * convite é coberto pela integração de inviteMember, e aqui só a página /convite/[id].
 */
test('convite: cria a conta, entra na equipe e vê o menu do seu papel', async ({
  page,
  browser,
  baseURL,
}) => {
  await resetAuthRateLimitsStandalone();
  const slug = 'pousada-do-convite';
  const ownerEmail = 'dono@convite.com.br';
  const guestEmail = 'recepcao@convite.com.br';

  // Hotel do convite, criado pela própria tela de cadastro (num contexto separado).
  const ctx = await browser.newContext({ baseURL });
  const ownerPage = await ctx.newPage();
  await ownerPage.goto('/cadastro');
  await ownerPage.getByLabel('Seu nome').fill('Rita Albuquerque');
  await ownerPage.getByLabel('E-mail').fill(ownerEmail);
  await ownerPage.getByLabel('Senha').fill('senha-forte-123');
  await ownerPage.getByLabel('Nome da pousada').fill('Pousada do Convite');
  await ownerPage.getByRole('checkbox', { name: /Li e aceito/ }).check();
  await ownerPage.getByRole('button', { name: 'Criar minha conta' }).click();
  await expect(ownerPage).toHaveURL(new RegExp(`/${slug}$`));
  await ctx.close();

  const invitationId = randomUUID();
  const db = new pg.Client(e2eOwnerUrl());
  await db.connect();
  try {
    await db.query(
      `insert into invitation (id, organization_id, email, role, status, expires_at, created_at, inviter_id)
       select $1, o.id, $2, 'front_desk', 'pending', now() + interval '7 days', now(), u.id
         from organization o, "user" u where o.slug = $3 and u.email = $4`,
      [invitationId, guestEmail, slug, ownerEmail],
    );
  } finally {
    await db.end();
  }

  await page.goto(`/convite/${invitationId}`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Pousada do Convite');
  await expect(page.getByText('Recepção', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Criar conta e aceitar' }).click();
  await expect(page.getByText('Informe seu nome')).toBeVisible();

  await page.getByLabel('Seu nome').fill('Joana Ferraz');
  await page.getByLabel('Crie uma senha').fill('senha-da-joana');
  await page.getByRole('button', { name: 'Criar conta e aceitar' }).click();

  await expect(page).toHaveURL(new RegExp(`/${slug}$`));
  const sidebar = page.getByRole('navigation', { name: 'Navegação principal' });
  await expect(sidebar.getByText('Reservas')).toBeVisible();
  // Recepção não administra o hotel: sem Configurações e sem formulário de convite.
  await expect(sidebar.getByText('Configurações')).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Convidar a equipe' })).toHaveCount(0);

  await sidebar.getByRole('link', { name: 'Equipe', exact: true }).click();
  await expect(page.getByRole('cell', { name: guestEmail })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Enviar convite' })).toHaveCount(0);
  // Convites pendentes (e-mails) só para quem administra a equipe.
  await expect(page.getByRole('heading', { name: 'Convites pendentes' })).toHaveCount(0);

  // Convite usado não pode ser reaproveitado.
  await page.goto(`/convite/${invitationId}`);
  await expect(page.getByRole('heading', { name: 'Este convite já foi usado' })).toBeVisible();
});
