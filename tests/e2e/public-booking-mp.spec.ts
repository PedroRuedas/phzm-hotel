import { expect, type Page, test } from '@playwright/test';
import pg from 'pg';

import { sealSecret } from '@/server/security/secrets';

import { E2E_PAYMENTS_KEY, e2eOwnerUrl } from './support/db-urls';
import { addDays, seedOwner, seedRooms, todayInSaoPaulo } from './support/map-seed';

/**
 * Reserva pelo site num hotel que recebe pelo Mercado Pago. O servidor do E2E roda com
 * `MP_FAKE=1`: o MP falso do processo gera o Pix (QR e copia e cola). A conexão do hotel é
 * semeada no banco, com o token cifrado pela mesma chave do servidor.
 */
const SLUG = 'pousada-qr-mar';
const SLUG_LINK = 'pousada-link-mar';
const SLUG_ONLY_MP = 'pousada-so-mp';
const PIX_KEY = 'reservas@pousadaqrmar.com.br';

let db: pg.Client;
const today = todayInSaoPaulo();

test.describe.configure({ mode: 'serial' });

async function connectMp(tenantId: string) {
  process.env.PAYMENTS_ENCRYPTION_KEY = E2E_PAYMENTS_KEY;
  await db.query(
    `insert into mp_connection (tenant_id, mp_user_id, nickname, live_mode, access_token_enc,
       refresh_token_enc, expires_at, status, connected_by_user_id, updated_at)
     values ($1, '900100', 'HOTEL_TESTE', false, $2, null, now() + interval '100 days',
             'CONNECTED', 'e2e', now())`,
    [tenantId, sealSecret('FAKE-AT-E2E')],
  );
}

async function seedHotel(slug: string, hotelName: string, email: string, pixKey = true) {
  const { tenantId } = await seedOwner(db, {
    slug,
    hotelName,
    name: 'Clara Nunes',
    email,
    password: 'senha-forte-123',
  });
  await seedRooms(db, tenantId);
  await db.query(
    `insert into tenant_settings (tenant_id, public_booking_enabled, pix_key, pix_key_type,
                                  pix_holder_name, whatsapp_contact, updated_at)
     values ($1, true, $2, $3, 'Pousada Ltda', '+5511999990000', now())`,
    [tenantId, pixKey ? PIX_KEY : null, pixKey ? 'EMAIL' : null],
  );
  return tenantId;
}

let linkTenantId: string;
let onlyMpTenantId: string;

test.beforeAll(async () => {
  db = new pg.Client(e2eOwnerUrl());
  await db.connect();
  await connectMp(await seedHotel(SLUG, 'Pousada QR do Mar', 'clara@pousadaqrmar.com.br'));
  linkTenantId = await seedHotel(SLUG_LINK, 'Pousada Link do Mar', 'clara@pousadalinkmar.com.br');
  onlyMpTenantId = await seedHotel(
    SLUG_ONLY_MP,
    'Pousada Só MP',
    'clara@pousadasomp.com.br',
    false,
  );
  await connectMp(onlyMpTenantId);
});

// Todas as specs reservam do mesmo IP (127.0.0.1) e o site aceita 5 reservas por IP por hora:
// cada teste começa com a cota de reservas zerada, senão a ordem das specs decide quem falha.
test.beforeEach(async () => {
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

async function addStandardAndFill(page: Page, slug: string, offset: number) {
  const checkIn = addDays(today, offset);
  await page.goto(`/reservar/${slug}?de=${checkIn}&ate=${addDays(checkIn, 2)}`);
  await page
    .getByRole('article', { name: 'Standard' })
    .getByRole('button', { name: /Adicionar/ })
    .click();
  const form = page.getByRole('form', { name: 'Seus dados' });
  await form.getByLabel('Nome completo').fill('Joana Lima');
  await form.getByLabel('WhatsApp', { exact: true }).fill('(11) 98765-4321');
  await form.getByLabel('E-mail').fill('joana.lima@gmail.com');
  await form.getByRole('checkbox', { name: /Li e aceito/ }).check();
  return form;
}

test('celular: o hóspede informa o CPF e vê o QR do Pix com "Copiar"', async ({ page }) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 390, height: 844 });
  const form = await addStandardAndFill(page, SLUG, 20);
  await expect(form).toContainText('o QR do Pix');

  // CPF com dígito errado: recusa no campo, em português, sem sair da página.
  await form.getByLabel('CPF').fill('111.111.111-11');
  await form.getByRole('button', { name: 'Reservar e pagar o sinal' }).click();
  await expect(form.getByText('CPF inválido. Confira os 11 números.')).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/reservar/${SLUG}\\?`));
  await expectMobileFriendly(page);

  await form.getByLabel('CPF').fill('529.982.247-25');
  await form.getByRole('button', { name: 'Reservar e pagar o sinal' }).click();
  await page.waitForURL(new RegExp(`/reservar/${SLUG}/r/[A-Za-z0-9_-]{43}$`));
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Pague o sinal por Pix');
  await expect(page.getByTestId('deposit-amount')).toHaveText('R$ 150,00');
  await expect(page.getByRole('img', { name: 'QR code do Pix do sinal' })).toBeVisible();
  await expect(page.getByTestId('pix-copy-paste')).toHaveText(/^00020126FAKEPIX\d+$/);
  const copy = page.getByRole('button', { name: 'Copiar código Pix' });
  await expect(copy).toBeVisible();
  await expect(copy).toHaveText('Copiar');
  await expect(page.getByRole('timer')).toContainText(/\d{1,2}:\d{2}/);
  // Com o QR na tela, a chave manual não aparece (o hóspede não paga duas vezes).
  await expect(page.getByTestId('pix-key')).toHaveCount(0);
  // O CPF nunca chega ao navegador.
  expect(await page.content()).not.toContain('52998224725');
  await expectMobileFriendly(page);
});

test('link sem Pix ainda: a tela pede o CPF e então mostra o QR', async ({ page }) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 390, height: 844 });
  // Reserva feita com o Pix manual; o hotel conecta o MP depois (como o link do balcão).
  const form = await addStandardAndFill(page, SLUG_LINK, 22);
  await form.getByRole('button', { name: 'Reservar e pagar o sinal' }).click();
  await page.waitForURL(new RegExp(`/reservar/${SLUG_LINK}/r/[A-Za-z0-9_-]{43}$`));
  await expect(page.getByTestId('pix-key')).toHaveText(PIX_KEY);
  await connectMp(linkTenantId);
  await page.reload();

  const payer = page.getByRole('form', { name: 'Dados para o Pix' });
  await expect(payer).toBeVisible();
  await expect(page.getByTestId('pix-key')).toHaveCount(0);
  await expectMobileFriendly(page);
  await payer.getByLabel('CPF de quem paga').fill('123');
  await payer.getByRole('button', { name: 'Gerar o Pix' }).click();
  await expect(payer.getByText('CPF inválido. Confira os 11 números.')).toBeVisible();

  await payer.getByLabel('CPF de quem paga').fill('529.982.247-25');
  await payer.getByRole('button', { name: 'Gerar o Pix' }).click();
  await expect(page.getByRole('img', { name: 'QR code do Pix do sinal' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Copiar código Pix' })).toBeVisible();
  await expect(payer).toHaveCount(0);
  await expectMobileFriendly(page);
});

test('hotel só do MP com a conta caída e sem QR aberto: a página manda falar com o hotel', async ({
  page,
}) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 390, height: 844 });
  const form = await addStandardAndFill(page, SLUG_ONLY_MP, 24);
  await form.getByLabel('CPF').fill('529.982.247-25');
  await form.getByRole('button', { name: 'Reservar e pagar o sinal' }).click();
  await page.waitForURL(new RegExp(`/reservar/${SLUG_ONLY_MP}/r/[A-Za-z0-9_-]{43}$`));
  await expect(page.getByRole('img', { name: 'QR code do Pix do sinal' })).toBeVisible();

  // O Pix venceu e a conta do MP precisa ser reconectada; o hotel não tem chave manual.
  await db.query(
    `update payment set status = 'EXPIRED' where tenant_id = $1 and method = 'PIX_MP'`,
    [onlyMpTenantId],
  );
  await db.query(`update mp_connection set status = 'NEEDS_RECONNECT' where tenant_id = $1`, [
    onlyMpTenantId,
  ]);
  await page.reload();
  await expect(page.getByTestId('pix-unavailable')).toContainText(
    'Não conseguimos gerar o Pix agora. Fale com o hotel para combinar o pagamento.',
  );
  await expect(page.getByRole('button', { name: 'Tentar de novo' })).toHaveCount(0);
  await expect(page.getByTestId('pix-key')).toHaveCount(0);
  await expect(page.getByRole('img', { name: 'QR code do Pix do sinal' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Falar com o hotel pelo WhatsApp' })).toHaveAttribute(
    'href',
    /^https:\/\/wa\.me\/5511999990000/,
  );
  await expectMobileFriendly(page);
});
