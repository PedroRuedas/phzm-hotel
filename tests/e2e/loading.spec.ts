import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

import { expect, type Page, type Request, test } from '@playwright/test';
import { hashPassword } from 'better-auth/crypto';
import pg from 'pg';

import { e2eOwnerUrl } from './support/db-urls';
import { resetAuthRateLimits } from './support/rate-limits';
import {
  addDays,
  seedOwner,
  seedReservation,
  seedRooms,
  todayInSaoPaulo,
} from './support/map-seed';

/**
 * Telas de carregamento (Task 10): o skeleton da aba aparece antes do conteúdo e some quando
 * ele chega; o item do menu clicado mostra que está carregando; com reduced-motion, nada
 * se mexe. A lentidão é simulada segurando a requisição da rota no navegador.
 */
const SLUG = 'pousada-carrega';
const OWNER = {
  name: 'Rita Prado',
  email: 'rita@pousadacarrega.com.br',
  password: 'senha-forte-123',
};
const HOUSEKEEPER = {
  name: 'Davi Souza',
  email: 'davi@pousadacarrega.com.br',
  password: 'senha-forte-456',
};
const STATE = path.join(os.tmpdir(), `phzm-e2e-loading-${process.pid}.json`);

let db: pg.Client;
let tenantId: string;

test.describe.configure({ mode: 'serial' });
test.use({ storageState: STATE, viewport: { width: 1400, height: 900 } });

test.beforeAll(async ({ browser, baseURL }) => {
  db = new pg.Client(e2eOwnerUrl());
  await db.connect();
  await resetAuthRateLimits(db);
  ({ tenantId } = await seedOwner(db, {
    slug: SLUG,
    hotelName: 'Pousada Carrega',
    ...OWNER,
  }));
  const seed = await seedRooms(db, tenantId);
  const checkIn = addDays(todayInSaoPaulo(), 1);
  await seedReservation(db, tenantId, {
    guest: 'Teresa Lobo',
    code: 'TER123',
    roomId: seed.rooms.r101,
    ratePlanId: seed.plans.standard,
    checkIn,
    checkOut: addDays(checkIn, 2),
    nightly: 25000,
  });

  const ctx = await browser.newContext({ baseURL, storageState: undefined });
  const page = await ctx.newPage();
  await page.goto('/entrar');
  await page.getByLabel('E-mail').fill(OWNER.email);
  await page.getByLabel('Senha').fill(OWNER.password);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page).toHaveURL(new RegExp(`/${SLUG}$`));
  await ctx.storageState({ path: STATE });
  await ctx.close();
});

test.afterAll(async () => {
  await db?.end();
});

/** Requisição de dados de rota (RSC) do App Router para `pathname`. */
function isRouteData(request: Request, pathname: string): boolean {
  return (
    new URL(request.url()).pathname === pathname &&
    (request.headers()['rsc'] === '1' || new URL(request.url()).searchParams.has('_rsc'))
  );
}

function isPrefetch(request: Request): boolean {
  return request.headers()['next-router-prefetch'] !== undefined;
}

/**
 * Segura as requisições de dados de `pathname` (só a navegação, ou também o prefetch) até
 * `release()`. Devolve a função que solta tudo.
 */
async function holdRoute(
  page: Page,
  pathname: string,
  { prefetch }: { prefetch: boolean },
): Promise<() => void> {
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    (url) => url.pathname === pathname,
    async (route) => {
      const request = route.request();
      if (isRouteData(request, pathname) && (prefetch || !isPrefetch(request))) await released;
      await route.fallback();
    },
  );
  return release;
}

const sidebar = (page: Page) => page.getByRole('navigation', { name: 'Navegação principal' });

test('desktop: o skeleton do mapa aparece antes da grade e some quando ela chega', async ({
  page,
}) => {
  // O prefetch passa (traz o loading.tsx); a navegação de verdade fica presa.
  const prefetched = page.waitForRequest((r) => isRouteData(r, `/${SLUG}/mapa`) && isPrefetch(r));
  const release = await holdRoute(page, `/${SLUG}/mapa`, { prefetch: false });
  await page.goto(`/${SLUG}`);
  await prefetched;
  await page.waitForLoadState('networkidle');

  await sidebar(page).getByRole('link', { name: 'Mapa' }).click();
  const loading = page.locator('[role="status"]', {
    hasText: 'Carregando o mapa…',
  });
  await expect(loading).toBeAttached();
  await expect(loading.locator('[data-slot="skeleton"]').first()).toBeVisible();
  await expect(page.locator('[data-slot="route-progress"]').first()).toBeVisible();
  // O shell continua: a lateral não vira skeleton.
  await expect(sidebar(page).getByRole('link', { name: 'Mapa' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Mapa de reservas' })).toHaveCount(0);

  release();
  await expect(page.getByRole('region', { name: 'Mapa de reservas' })).toBeVisible();
  await expect(page.getByRole('heading', { level: 1, name: 'Mapa' })).toBeVisible();
  await expect(loading).toHaveCount(0);
});

test('o item do menu fica pendente até a aba chegar', async ({ page }) => {
  // Sem prefetch, a navegação espera a rota inteira: é aí que o item precisa responder.
  // O prefetch também fica preso; ele ter saído mostra que a página já hidratou.
  const prefetching = page.waitForRequest(
    (r) => isRouteData(r, `/${SLUG}/equipe`) && isPrefetch(r),
  );
  const release = await holdRoute(page, `/${SLUG}/equipe`, { prefetch: true });
  await page.goto(`/${SLUG}`);
  await prefetching;

  const link = sidebar(page).getByRole('link', { name: 'Equipe' });
  const indicator = link.locator('[data-slot="nav-pending"]');
  await expect(indicator).toHaveAttribute('data-pending', 'false');
  await link.click();
  await expect(indicator).toHaveAttribute('data-pending', 'true');
  await expect(page.locator('[data-slot="route-progress"]').first()).toBeVisible();
  // O conteúdo que vai ser trocado fica ocupado (e as regiões vivas, não).
  await expect(page.locator('#conteudo')).toHaveAttribute('aria-busy', 'true');
  // Ainda na página de antes.
  await expect(page.getByRole('heading', { level: 1, name: 'Hoje' })).toBeVisible();

  release();
  await expect(page.getByRole('heading', { level: 1, name: 'Equipe' })).toBeVisible();
  await expect(indicator).toHaveAttribute('data-pending', 'false');
  await expect(page.locator('[data-slot="route-progress"]')).toHaveCount(0);
  await expect(page.locator('#conteudo')).not.toHaveAttribute('aria-busy');
});

test.describe('celular', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('folha "Mais": continua aberta e pendente até a aba chegar, depois fecha', async ({
    page,
  }) => {
    const prefetching = page.waitForRequest(
      (r) => isRouteData(r, `/${SLUG}/quartos`) && isPrefetch(r),
    );
    const release = await holdRoute(page, `/${SLUG}/quartos`, { prefetch: true });
    await page.goto(`/${SLUG}`);
    await page
      .getByRole('navigation', { name: 'Navegação rápida' })
      .getByRole('button', {
        name: 'Mais',
      })
      .click();
    const sheet = page.getByRole('dialog', { name: 'Mais opções' });
    await prefetching;
    const link = sheet.getByRole('link', { name: 'Quartos' });
    await link.click();
    await expect(link.locator('[data-slot="nav-pending"]')).toHaveAttribute('data-pending', 'true');
    await expect(sheet).toBeVisible();
    await expect(page.locator('[data-slot="route-progress"]').first()).toBeAttached();

    release();
    await expect(page.getByRole('heading', { level: 1, name: 'Quartos' })).toBeVisible();
    await expect(sheet).toBeHidden();
    await expect(page.locator('[data-slot="route-progress"]')).toHaveCount(0);
  });
});

test('reduced-motion: skeleton e barra ficam parados; a barra ainda entra com atraso', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const prefetched = page.waitForRequest(
    (r) => isRouteData(r, `/${SLUG}/reservas`) && isPrefetch(r),
  );
  const release = await holdRoute(page, `/${SLUG}/reservas`, { prefetch: false });
  await page.goto(`/${SLUG}`);
  await prefetched;
  await page.waitForLoadState('networkidle');

  await sidebar(page).getByRole('link', { name: 'Reservas' }).click();
  const loading = page.locator('[role="status"]', {
    hasText: 'Carregando as reservas…',
  });
  const skeleton = loading.locator('[data-slot="skeleton"]').first();
  await expect(skeleton).toBeVisible();
  const animations = await page.evaluate(() =>
    [...document.querySelectorAll('[data-slot="skeleton"], [data-slot="route-progress-bar"]')].map(
      (el) => getComputedStyle(el).animationName,
    ),
  );
  expect(animations.length).toBeGreaterThan(0);
  expect(new Set(animations)).toEqual(new Set(['none']));
  // A entrada (só opacidade, com atraso) continua: sem ela a barra piscaria.
  const track = await page
    .locator('[data-slot="route-progress"]')
    .first()
    .evaluate((el) => {
      const style = getComputedStyle(el);
      return { name: style.animationName, delay: style.animationDelay };
    });
  expect(track).toEqual({ name: 'appear', delay: '0.15s' });

  release();
  await expect(page.getByRole('list', { name: 'Reservas' })).toBeVisible();
  await expect(loading).toHaveCount(0);
});

test('com os skeletons, aba sem permissão continua 403 (o portão fica acima do loading)', async ({
  browser,
  baseURL,
}) => {
  const userId = randomUUID();
  await db.query(
    `insert into "user" (id, name, email, email_verified, updated_at) values ($1, $2, $3, true, now())`,
    [userId, HOUSEKEEPER.name, HOUSEKEEPER.email],
  );
  await db.query(
    `insert into account (id, account_id, provider_id, user_id, password, updated_at)
     values ($1, $2, 'credential', $2, $3, now())`,
    [randomUUID(), userId, await hashPassword(HOUSEKEEPER.password)],
  );
  await db.query(
    `insert into member (id, organization_id, user_id, role, created_at)
     values ($1, $2, $3, 'housekeeping', now())`,
    [randomUUID(), tenantId, userId],
  );

  const ctx = await browser.newContext({ baseURL, storageState: undefined });
  const page = await ctx.newPage();
  await page.goto('/entrar');
  await page.getByLabel('E-mail').fill(HOUSEKEEPER.email);
  await page.getByLabel('Senha').fill(HOUSEKEEPER.password);
  await page.getByRole('button', { name: 'Entrar' }).click();
  // A Limpeza vai direto para a Governança (a única tela dela).
  await expect(page).toHaveURL(new RegExp(`/${SLUG}/governanca$`));

  for (const tab of [
    'mapa',
    'reservas',
    'reservas/nova',
    // A ficha (existente e inexistente): a permissão vem antes de dizer se o código existe.
    'reservas/TER123',
    'reservas/ZZZZZZ',
    'quartos',
    'tarifas',
    'configuracoes',
    'indicadores',
  ]) {
    const response = await page.goto(`/${SLUG}/${tab}`);
    expect(response?.status(), tab).toBe(403);
  }
  // As abas que a governança pode ver abrem normalmente.
  expect((await page.goto(`/${SLUG}/governanca`))?.status()).toBe(200);
  expect((await page.goto(`/${SLUG}/equipe`))?.status()).toBe(200);
  await ctx.close();
});

test('reduced-motion: a tela de entrar ainda espera o atraso antes de aparecer, e a página fica inerte', async ({
  browser,
  baseURL,
}) => {
  const ctx = await browser.newContext({
    baseURL,
    storageState: undefined,
    reducedMotion: 'reduce',
  });
  const page = await ctx.newPage();
  await page.goto('/entrar');
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    (url) => url.pathname === '/entrar',
    async (route) => {
      if (route.request().method() === 'POST') await released;
      await route.fallback();
    },
  );
  await page.getByLabel('E-mail').fill(OWNER.email);
  await page.getByLabel('Senha').fill(OWNER.password);
  await page.getByRole('button', { name: 'Entrar' }).click();

  const overlay = page.locator('[data-slot="brand-loading"]');
  await expect(overlay).toBeAttached();
  // Logo depois do clique: ainda transparente (o atraso de 450ms vale com reduced-motion).
  const early = await overlay.evaluate((el) => {
    const style = getComputedStyle(el);
    return {
      opacity: Number(style.opacity),
      name: style.animationName,
      delay: style.animationDelay,
    };
  });
  expect(early).toEqual({ opacity: 0, name: 'appear', delay: '0.45s' });
  await expect(overlay).toHaveCSS('opacity', '1');
  // O resto da página fica inerte enquanto a tela cobre.
  const allInert = await page.evaluate(() =>
    [...document.body.children]
      .filter((el) => el.getAttribute('data-slot') !== 'blocking-overlay')
      .every((el) => (el as HTMLElement).inert),
  );
  expect(allInert).toBe(true);

  release();
  await expect(page).toHaveURL(new RegExp(`/${SLUG}$`));
  await ctx.close();
});

test('acima dos skeletons: sem sessão redireciona e hotel alheio dá 404', async ({
  browser,
  baseURL,
  page,
}) => {
  // Logado, slug que não é dele (nem existe): 404, não 200 com skeleton.
  const alien = await page.goto('/pousada-que-nao-existe/mapa');
  expect(alien?.status()).toBe(404);

  const ctx = await browser.newContext({ baseURL, storageState: undefined });
  const response = await ctx.request.get(`/${SLUG}/mapa`, { maxRedirects: 0 });
  expect(response.status()).toBe(307);
  // O guard do hotel manda de volta para a casa do hotel depois de entrar.
  expect(response.headers()['location']).toBe(`/entrar?next=${encodeURIComponent(`/${SLUG}`)}`);
  await ctx.close();
});
