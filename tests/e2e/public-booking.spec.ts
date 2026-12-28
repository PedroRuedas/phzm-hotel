import { expect, type Page, test } from '@playwright/test';
import pg from 'pg';

import { hotelLider } from '@/brands/hotel-lider/brand';
import { setTenantBrand } from '@/modules/tenants/brand';

import { e2eOwnerUrl } from './support/db-urls';
import { resetAuthRateLimits } from './support/rate-limits';
import { addDays, seedOwner, seedRooms, todayInSaoPaulo } from './support/map-seed';

/**
 * Reserva pelo site, do lado do hóspede (sem sessão): buscar, montar o carrinho, preencher,
 * aceitar e criar; a tela de pagamento com o Pix manual; a recepção confirma o sinal pela
 * ficha (outro contexto, logado) e a página do hóspede passa a mostrar "Reserva confirmada"
 * no polling. Hotel, quartos e configurações semeados no banco.
 */
const SLUG = 'pousada-site-sol';
const OWNER = {
  name: 'Clara Nunes',
  email: 'clara@pousadasitesol.com.br',
  password: 'senha-forte-123',
};
const PIX_KEY = 'reservas@pousadasitesol.com.br';

let db: pg.Client;
let tenantId: string;
const today = todayInSaoPaulo();

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  db = new pg.Client(e2eOwnerUrl());
  await db.connect();
  ({ tenantId } = await seedOwner(db, { slug: SLUG, hotelName: 'Pousada Sol do Site', ...OWNER }));
  await seedRooms(db, tenantId);
  await db.query(
    `insert into tenant_settings (tenant_id, public_booking_enabled, pix_key, pix_key_type,
                                  pix_holder_name, whatsapp_contact, public_description, updated_at)
     values ($1, true, $2, 'EMAIL', 'Pousada Sol do Site Ltda', '+5511999990000',
             'Quartos com varanda a duas quadras da praia.', now())`,
    [tenantId, PIX_KEY],
  );
});

// Todas as specs reservam do mesmo IP (127.0.0.1) e o site aceita 5 reservas por IP por hora:
// cada teste começa com a cota de reservas zerada, senão a ordem das specs decide quem falha.
test.beforeEach(async () => {
  await resetAuthRateLimits(db);
  await db.query(`delete from rate_limit_hit where key like 'booking:create:ip:%'`);
});

test.afterAll(async () => {
  await db?.end();
});

/** Sem rolagem lateral e todo alvo de toque do conteúdo com pelo menos 44px de altura. */
async function expectMobileFriendly(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, 'rolagem horizontal').toBeLessThanOrEqual(0);
  const targets = page.locator(
    'main button:visible, main a:visible, main select:visible, main input:visible',
  );
  const count = await targets.count();
  expect(count).toBeGreaterThan(0);
  for (let i = 0; i < count; i++) {
    const target = targets.nth(i);
    const isCheckbox = (await target.getAttribute('type')) === 'checkbox';
    const box = await (
      isCheckbox ? target.locator('xpath=ancestor::label[1]') : target
    ).boundingBox();
    expect(box!.height, `alvo ${i} com menos de 44px`).toBeGreaterThanOrEqual(44);
  }
}

test('celular: busca, carrinho, reserva, Pix e a confirmação da recepção', async ({
  browser,
  baseURL,
  page,
}) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/reservar/${SLUG}`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Pousada Sol do Site');
  await expect(page.getByRole('heading', { name: 'Mapa dos apartamentos' })).toBeVisible();
  for (const landmark of ['banner', 'contentinfo'] as const) {
    await expect(page.getByRole(landmark).getByRole('link', { name: 'Equipe' })).toHaveAttribute(
      'href',
      `/entrar/${SLUG}`,
    );
  }
  await expectMobileFriendly(page);

  const checkIn = addDays(today, 20);
  const search = page.getByRole('search', { name: 'Buscar quartos' });
  await search.getByLabel('Entrada').fill(checkIn);
  await search.getByLabel('Saída').fill(addDays(checkIn, 2));
  await search.getByLabel('Adultos').selectOption('2');
  await search.getByRole('button', { name: 'Ver quartos' }).click();

  // Standard: R$ 250 × 2 noites = R$ 500.
  const standard = page.getByRole('article', { name: 'Standard' });
  await expect(standard).toContainText('R$ 500,00');
  await expect(page.getByRole('article', { name: 'Superior' })).toContainText('R$ 600,00');
  await expectMobileFriendly(page);
  await standard.getByRole('button', { name: /Adicionar/ }).click();

  const cart = page.getByRole('region', { name: 'Sua reserva' });
  await expect(cart).toContainText('Standard');
  // Sinal padrão: 30% de R$ 500.
  await expect(cart).toContainText('R$ 150,00');

  const form = page.getByRole('form', { name: 'Seus dados' });
  await form.getByLabel('Nome completo').fill('Joana Lima');
  await form.getByLabel('WhatsApp', { exact: true }).fill('(11) 98765-4321');
  await form.getByLabel('E-mail').fill('joana.lima@gmail.com');
  await form.getByRole('checkbox', { name: /Li e aceito/ }).check();
  await expectMobileFriendly(page);
  await form.getByRole('button', { name: 'Reservar e pagar o sinal' }).click();

  await page.waitForURL(new RegExp(`/reservar/${SLUG}/r/[A-Za-z0-9_-]{43}$`));
  const guestUrl = page.url();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Pague o sinal por Pix');
  const code = (await page.getByTestId('reservation-code').innerText()).trim();
  expect(code).toMatch(/^[A-Z0-9]{6}$/);
  await expect(page.getByTestId('deposit-amount')).toHaveText('R$ 150,00');
  await expect(page.getByTestId('pix-key')).toHaveText(PIX_KEY);
  await expect(page.getByRole('button', { name: 'Copiar chave Pix' })).toBeVisible();
  await expect(page.getByRole('timer')).toContainText(/\d{1,2}:\d{2}/);
  await expect(page.getByText('j***@g***.com')).toBeVisible();
  // Página com token: fora dos buscadores e de qualquer cache compartilhado.
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', /noindex/);
  const pageResponse = await page.request.get(guestUrl);
  expect(pageResponse.headers()['cache-control']).toMatch(/no-store|private/);
  const statusResponse = await page.request.get(`${guestUrl}/status`);
  expect(statusResponse.status()).toBe(200);
  expect(statusResponse.headers()['cache-control']).toMatch(/no-store|private/);
  await expectMobileFriendly(page);

  // A recepção, logada em outro contexto, confirma o sinal pela ficha.
  const desk = await browser.newContext({ baseURL });
  const deskPage = await desk.newPage();
  await deskPage.goto('/entrar');
  await deskPage.getByLabel('E-mail').fill(OWNER.email);
  await deskPage.getByLabel('Senha').fill(OWNER.password);
  await deskPage.getByRole('button', { name: 'Entrar' }).click();
  await expect(deskPage).toHaveURL(new RegExp(`/${SLUG}$`));
  await deskPage.goto(`/${SLUG}/reservas/${code}`);
  await deskPage.getByRole('button', { name: 'Confirmar recebimento do sinal' }).click();
  await deskPage
    .getByRole('form', { name: 'Confirmar sinal' })
    .getByRole('button', { name: 'Confirmar sinal' })
    .click();
  await expect(
    deskPage.getByRole('button', { name: 'Confirmar recebimento do sinal' }),
  ).toHaveCount(0);
  await desk.close();

  // O polling (a cada 15 s) traz o novo status, sem recarregar a página.
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Reserva confirmada', {
    timeout: 30_000,
  });
  expect(page.url()).toBe(guestUrl);
  await expect(page.getByTestId('pix-key')).toHaveCount(0);
  await expect(page.getByRole('link', { name: /WhatsApp/ })).toHaveAttribute(
    'href',
    /^https:\/\/wa\.me\/5511999990000/,
  );
});

test.describe('navegador em outro fuso (UTC)', () => {
  test.use({ timezoneId: 'UTC' });

  test('a hora do prazo sai no fuso do hotel, sem erro de hidratação', async ({ page }) => {
    const errors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text());
    });
    page.on('pageerror', (err) => errors.push(err.message));

    await page.goto(`/reservar/${SLUG}?de=${addDays(today, 30)}&ate=${addDays(today, 31)}`);
    await page
      .getByRole('article', { name: 'Standard' })
      .getByRole('button', { name: /Adicionar/ })
      .click();
    const form = page.getByRole('form', { name: 'Seus dados' });
    await form.getByLabel('Nome completo').fill('Rui Prado');
    await form.getByLabel('WhatsApp', { exact: true }).fill('(21) 99876-5432');
    await form.getByLabel('E-mail').fill('rui@example.com');
    await form.getByRole('checkbox', { name: /Li e aceito/ }).check();
    await form.getByRole('button', { name: 'Reservar e pagar o sinal' }).click();
    await page.waitForURL(new RegExp(`/reservar/${SLUG}/r/[A-Za-z0-9_-]{43}$`));

    const { holdExpiresAt } = (await (await page.request.get(`${page.url()}/status`)).json()) as {
      holdExpiresAt: string;
    };
    const saoPaulo = new Intl.DateTimeFormat('pt-BR', {
      hour: '2-digit',
      minute: '2-digit',
      timeZone: 'America/Sao_Paulo',
    }).format(new Date(holdExpiresAt));
    await expect(page.getByRole('timer')).toHaveAccessibleName(`Tempo para pagar, até ${saoPaulo}`);
    await expect(page.getByRole('timer')).toHaveText(/^(29|30):\d{2}$/);
    // Produção: o React minifica (#418 texto diferente, #423/#425 recuperação).
    expect(errors.filter((e) => /hydrat|#418|#423|#425/i.test(e))).toEqual([]);
  });
});

test('token de outra reserva ou inexistente: 404', async ({ page }) => {
  const response = await page.goto(`/reservar/${SLUG}/r/${'A'.repeat(43)}`);
  expect(response?.status()).toBe(404);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Não encontramos esta página');
});

test('desktop: com a marca do hotel-lider, a página pública usa o --primary da marca', async ({
  page,
}) => {
  await setTenantBrand(db, { tenantSlug: SLUG, brandKey: hotelLider.key });
  try {
    await page.setViewportSize({ width: 1400, height: 900 });
    await page.goto(`/reservar/${SLUG}`);
    await expect(page.getByRole('img', { name: hotelLider.logo.alt }).first()).toBeVisible();
    await expect(page.getByText('Reservas por Phzm Hotel')).toBeVisible();
    const primary = await page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue('--primary').trim(),
    );
    expect(primary).toBe(hotelLider.light.primary);
  } finally {
    await setTenantBrand(db, { tenantSlug: SLUG, brandKey: null });
  }
});
