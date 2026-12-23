import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { hashPassword } from 'better-auth/crypto';
import { type Browser, type BrowserContext, expect, type Page, test } from '@playwright/test';
import pg from 'pg';

import { e2eOwnerUrl } from './support/db-urls';
import { resetAuthRateLimits } from './support/rate-limits';
import {
  addDays,
  seedOwner,
  seedReservation,
  seedRooms,
  todayInSaoPaulo,
  type MapSeed,
} from './support/map-seed';

/**
 * Operação do dia (Fase 5A), do balcão ao quarto limpo. A Recepção cria a reserva e manda o
 * pré-check-in; o hóspede preenche a ficha no celular; check-in, consumo de R$ 15,00, saída
 * recusada com "Falta receber", pagamento e saída. A Limpeza, no celular, leva o quarto de Sujo
 * a Limpo. O dono vê os Indicadores, baixa os dados do hóspede e os anonimiza. Cada papel entra
 * pelo login de verdade (sessão guardada na primeira vez que o teste precisa dela).
 */
const SLUG = 'pousada-operacao-serra';
const HOTEL = 'Pousada Operação da Serra';
const PASSWORD = 'senha-forte-123';
const OWNER = { name: 'Helena Duarte', email: 'helena@operacaoserra.com.br' };
const DESK = { name: 'Rita Campos', email: 'rita@operacaoserra.com.br' };
const CLEANER = { name: 'Zilda Rocha', email: 'zilda@operacaoserra.com.br' };
const GUEST = {
  name: 'Marina Couto',
  firstName: 'Marina',
  phone: '(11) 98765-4321',
  email: 'marina.couto@example.com',
  cpf: '529.982.247-25',
};
const MOBILE = { width: 390, height: 844 };

type Role = 'owner' | 'desk' | 'cleaner';
const STATE: Record<Role, string> = {
  owner: path.join(os.tmpdir(), `phzm-e2e-operacao-dono-${process.pid}.json`),
  desk: path.join(os.tmpdir(), `phzm-e2e-operacao-recepcao-${process.pid}.json`),
  cleaner: path.join(os.tmpdir(), `phzm-e2e-operacao-limpeza-${process.pid}.json`),
};
const USER: Record<Role, { email: string }> = { owner: OWNER, desk: DESK, cleaner: CLEANER };

let db: pg.Client;
let tenantId: string;
let seed: MapSeed;
/** Código da reserva criada no primeiro teste; os seguintes continuam dela. */
let code = '';
const signedIn = new Set<Role>();
const contexts: BrowserContext[] = [];
const today = todayInSaoPaulo();

test.describe.configure({ mode: 'serial' });

/** Membro do hotel direto no banco, com o mesmo hash de senha do Better Auth. */
async function seedMember(
  role: 'front_desk' | 'housekeeping',
  user: { name: string; email: string },
): Promise<void> {
  const userId = randomUUID();
  await db.query(
    `insert into "user" (id, name, email, email_verified, updated_at) values ($1, $2, $3, true, now())`,
    [userId, user.name, user.email],
  );
  await db.query(
    `insert into account (id, account_id, provider_id, user_id, password, updated_at)
     values ($1, $2, 'credential', $2, $3, now())`,
    [randomUUID(), userId, await hashPassword(PASSWORD)],
  );
  await db.query(
    `insert into member (id, organization_id, user_id, role, created_at)
     values ($1, $2, $3, $4, now())`,
    [randomUUID(), tenantId, userId, role],
  );
}

test.beforeAll(async () => {
  db = new pg.Client(e2eOwnerUrl());
  await db.connect();
  ({ tenantId } = await seedOwner(db, {
    slug: SLUG,
    hotelName: HOTEL,
    ...OWNER,
    password: PASSWORD,
  }));
  await seedMember('front_desk', DESK);
  await seedMember('housekeeping', CLEANER);
  // Uma vez só: os testes continuam a mesma reserva, do balcão até o quarto limpo.
  seed = await seedRooms(db, tenantId);
});

test.afterAll(async () => {
  await db?.end();
});

test.beforeEach(async () => {
  await resetAuthRateLimits(db);
  await db.query(`delete from rate_limit_hit where key like 'booking:create:ip:%'`);
  await db.query(`delete from rate_limit_hit where key like 'precheckin:%'`);
});

test.afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.close();
});

/**
 * Página num contexto novo: com a sessão do papel (login de verdade na primeira vez) ou sem
 * sessão (o hóspede). `mobile` abre no tamanho de um celular.
 */
async function open(
  browser: Browser,
  baseURL: string | undefined,
  role: Role | null,
  { mobile = false }: { mobile?: boolean } = {},
): Promise<Page> {
  const base = {
    baseURL,
    locale: 'pt-BR',
    timezoneId: 'America/Sao_Paulo',
    ...(mobile ? { viewport: MOBILE } : {}),
  };
  if (role && !signedIn.has(role)) {
    const ctx = await browser.newContext(base);
    const page = await ctx.newPage();
    await page.goto('/entrar');
    await page.getByLabel('E-mail').fill(USER[role].email);
    await page.getByLabel('Senha').fill(PASSWORD);
    await page.getByRole('button', { name: 'Entrar' }).click();
    // A Limpeza cai em Governança (a tela Hoje a redireciona).
    await expect(page).toHaveURL(new RegExp(`/${SLUG}(/governanca)?$`));
    await ctx.storageState({ path: STATE[role] });
    await ctx.close();
    signedIn.add(role);
  }
  const ctx = await browser.newContext({ ...base, storageState: role ? STATE[role] : undefined });
  contexts.push(ctx);
  return ctx.newPage();
}

/** Sem rolagem horizontal e com alvos de toque de 44px (caixa de seleção: o rótulo inteiro). */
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
    expect(box, `alvo ${i} sem caixa`).not.toBeNull();
    expect(box!.height, `alvo ${i} com menos de 44px`).toBeGreaterThanOrEqual(44);
  }
}

/** Cartão do quarto numa coluna da Governança ("Sujo (1)", "Limpando (0)"...). */
function roomCard(page: Page, group: RegExp, room: string) {
  return page
    .getByRole('region', { name: group })
    .getByRole('listitem')
    .filter({ has: page.getByRole('heading', { name: `Quarto ${room}`, exact: true }) });
}

test('recepção cria a reserva e manda o pré-check-in; o hóspede preenche a ficha no celular', async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(90_000);
  const desk = await open(browser, baseURL, 'desk');
  await desk.goto(
    `/${SLUG}/reservas/nova?quarto=${seed.rooms.r101}&de=${today}&ate=${addDays(today, 1)}`,
  );
  const form = desk.getByRole('form', { name: 'Nova reserva' });
  await form.getByLabel('Nome do hóspede').fill(GUEST.name);
  await form.getByLabel('WhatsApp (opcional)').fill(GUEST.phone);
  await expect(form.locator('[data-field="total"]')).toHaveText(/R\$\s250,00/);
  await form.getByRole('button', { name: 'Criar reserva' }).click();
  await desk.waitForURL(new RegExp(`/${SLUG}/reservas/[A-Z0-9]{6}$`));
  code = new URL(desk.url()).pathname.split('/').at(-1)!;
  await expect(desk.locator('[data-field="ficha-status"]')).toContainText('Ficha incompleta');

  // O link só aparece logo depois de gerado; o WhatsApp já leva o texto com ele.
  const card = desk.locator('[data-field="precheckin"]');
  await card.getByRole('button', { name: 'Gerar link do pré-check-in' }).click();
  const link = card.getByRole('link', { name: /\/pre-checkin\// });
  const href = await link.getAttribute('href');
  expect(href).toMatch(/\/pre-checkin\/[A-Za-z0-9_-]{43}$/);
  await expect(card.getByRole('link', { name: 'Abrir no WhatsApp' })).toHaveAttribute(
    'href',
    /^https:\/\/wa\.me\/5511987654321\?text=/,
  );

  // O hóspede, sem login e no celular.
  const guest = await open(browser, baseURL, null, { mobile: true });
  const response = await guest.goto(href!);
  expect(response?.status()).toBe(200);
  await expect(guest.getByRole('heading', { level: 1 })).toContainText(`Olá, ${GUEST.firstName}!`);
  await expectMobileFriendly(guest);

  const ficha = guest.getByRole('form', { name: 'Ficha de hóspede' });
  await ficha.getByLabel('Nome completo').fill(GUEST.name);
  await ficha.getByLabel('Data de nascimento').fill('1990-05-20');
  await ficha.getByLabel('Gênero').selectOption('FEMININO');
  await ficha.getByLabel('Nacionalidade', { exact: true }).selectOption('BRASILEIRO');
  await ficha.getByLabel('CPF', { exact: true }).fill(GUEST.cpf);
  await ficha.getByLabel('WhatsApp ou telefone').fill(GUEST.phone);
  await ficha.getByLabel('E-mail', { exact: true }).fill(GUEST.email);
  await ficha.getByLabel('País de residência').selectOption('BR');
  await ficha.getByLabel('CEP', { exact: true }).fill('01310-100');
  await ficha.getByLabel('Rua', { exact: true }).fill('Avenida Paulista');
  await ficha.getByLabel('Número', { exact: true }).fill('1000');
  await ficha.getByLabel('Bairro').fill('Bela Vista');
  // A cidade vem da lista do IBGE, baixada quando o endereço aparece.
  await ficha.getByLabel('Cidade', { exact: true }).fill('São Paulo');
  await ficha.getByRole('button', { name: 'São Paulo (SP)', exact: true }).click();
  await expect(ficha.getByLabel('Cidade', { exact: true })).toHaveValue('São Paulo (SP)');
  await ficha.getByLabel('Motivo da viagem').selectOption('LAZER');
  await ficha.getByLabel('Meio de transporte').selectOption('AUTOMOVEL');
  await expectMobileFriendly(guest);
  await ficha.getByRole('checkbox', { name: /Autorizo/ }).check();
  await ficha.getByRole('button', { name: 'Enviar ficha' }).click();
  await expect(guest.getByText('Recebido, obrigado!')).toBeVisible();

  // De volta à recepção: a ficha está completa e o link não é mais oferecido.
  await desk.reload();
  await expect(desk.locator('[data-field="ficha-status"]')).toHaveText('Ficha completa');
  await expect(card).toContainText('Ficha enviada pelo hóspede em');
  await expect(card.getByRole('button', { name: /Gerar/ })).toHaveCount(0);
  // O CPF fica cifrado no banco, nunca em texto.
  const { rows } = await db.query<{ cpf_enc: string | null }>(
    `select g.cpf_enc from guest g join reservation r on r.guest_id = g.id
      where r.tenant_id = $1 and r.code = $2`,
    [tenantId, code],
  );
  expect(rows[0]!.cpf_enc).toBeTruthy();
  expect(rows[0]!.cpf_enc).not.toContain('52998224725');
});

test('check-in, consumo de R$ 15,00, saída recusada com "Falta receber" e liberada depois do pagamento', async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(90_000);
  const desk = await open(browser, baseURL, 'desk');
  await desk.goto(`/${SLUG}/reservas/${code}`);
  const header = desk.locator('main header');

  await desk.getByRole('button', { name: 'Fazer check-in' }).click();
  const checkIn = desk.getByRole('dialog', { name: 'Fazer check-in' });
  await checkIn.getByRole('button', { name: 'Confirmar check-in' }).click();
  await expect(checkIn).toBeHidden();
  await expect(header.getByText('Hospedada', { exact: true })).toBeVisible();

  await desk.getByRole('button', { name: 'Lançar consumo' }).click();
  const charge = desk.getByRole('dialog', { name: 'Lançar consumo' });
  await charge.getByLabel('Descrição').fill('Frigobar');
  await charge.getByLabel('Quantidade').fill('1');
  await charge.getByLabel('Preço unitário').fill('15,00');
  await charge.getByRole('button', { name: 'Lançar na conta' }).click();
  await expect(charge).toBeHidden();
  const account = desk.getByRole('region', { name: 'Conta', exact: true });
  await expect(account).toContainText('Frigobar');
  await expect(account).toContainText(/R\$\s15,00/);
  await expect(desk.locator('[data-field="balance"]')).toHaveText(/R\$\s265,00/);

  // A Recepção não libera pendência: com saldo a receber, a saída fica travada.
  await desk.getByRole('button', { name: 'Fazer check-out' }).click();
  const out = desk.getByRole('dialog', { name: 'Fazer check-out' });
  await expect(out.getByText(/Falta receber R\$\s265,00/)).toBeVisible();
  await expect(out.getByRole('button', { name: 'Confirmar check-out' })).toBeDisabled();
  await expect(out.getByLabel('Motivo da pendência')).toHaveCount(0);
  await out.getByRole('button', { name: 'Voltar' }).click();
  await expect(out).toBeHidden();

  await desk.getByRole('button', { name: 'Registrar pagamento' }).click();
  const pay = desk.getByRole('dialog', { name: 'Registrar pagamento' });
  await expect(pay.getByLabel('Valor')).toHaveValue('265,00');
  await pay.getByRole('button', { name: 'Registrar', exact: true }).click();
  await expect(pay).toBeHidden();
  await expect(desk.locator('[data-field="balance"]')).toHaveText(/R\$\s0,00/);

  await desk.getByRole('button', { name: 'Fazer check-out' }).click();
  await expect(out.locator('[data-field="checkout-balance"]')).toHaveText(/R\$\s0,00/);
  await out.getByRole('button', { name: 'Confirmar check-out' }).click();
  await expect(out).toBeHidden();
  await expect(header.getByText('Encerrada', { exact: true })).toBeVisible();

  // O quarto da última noite foi para a limpeza.
  const { rows } = await db.query<{ housekeeping_status: string }>(
    `select housekeeping_status from room where id = $1`,
    [seed.rooms.r101],
  );
  expect(rows).toEqual([{ housekeeping_status: 'DIRTY' }]);
});

test('governança no celular: o quarto que saiu está em Sujo e a Limpeza o leva até Limpo', async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(60_000);
  const cleaner = await open(browser, baseURL, 'cleaner', { mobile: true });
  await cleaner.goto(`/${SLUG}/governanca`);
  await expect(cleaner.getByRole('heading', { level: 1 })).toHaveText('Governança');
  const dirty = roomCard(cleaner, /^Sujo/, '101');
  await expect(dirty).toBeVisible();
  await expectMobileFriendly(cleaner);
  // A Limpeza nunca vê o nome do hóspede.
  await expect(cleaner.locator('main')).not.toContainText(GUEST.name);

  await dirty.getByRole('button', { name: 'Começar a limpar' }).click();
  const cleaning = roomCard(cleaner, /^Limpando/, '101');
  await cleaning.getByRole('button', { name: 'Marcar como limpo' }).click();
  const cleanGroup = cleaner.getByRole('region', { name: /^Limpo/ });
  await expect(cleanGroup.locator('details')).not.toHaveAttribute('open', '');
  await cleanGroup.locator('summary').click();
  await expect(roomCard(cleaner, /^Limpo/, '101')).toBeVisible();
  await expect(roomCard(cleaner, /^Sujo/, '101')).toHaveCount(0);
  await expect(roomCard(cleaner, /^Limpando/, '101')).toHaveCount(0);
  await expectMobileFriendly(cleaner);

  const { rows } = await db.query<{ from: string; to: string; source: string }>(
    `select "from", "to", source from housekeeping_event
      where tenant_id = $1 and room_id = $2 order by created_at`,
    [tenantId, seed.rooms.r101],
  );
  expect(rows).toEqual([
    { from: 'CLEAN', to: 'DIRTY', source: 'CHECKOUT' },
    { from: 'DIRTY', to: 'CLEANING', source: 'MANUAL' },
    { from: 'CLEANING', to: 'CLEAN', source: 'MANUAL' },
  ]);
});

test('dono vê os indicadores, baixa os dados do hóspede e os anonimiza', async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(90_000);
  const owner = await open(browser, baseURL, 'owner');
  await owner.goto(`/${SLUG}/indicadores`);
  await expect(owner.getByRole('heading', { level: 1 })).toHaveText('Indicadores');
  const numbers = owner.getByRole('region', { name: 'Números do período' });
  const kpi = (label: string) =>
    numbers
      .getByRole('article')
      .filter({ has: owner.getByRole('heading', { name: label, exact: true }) });
  await expect(kpi('Ocupação')).toBeVisible();
  await expect(kpi('Ocupação')).toContainText('%');
  await expect(kpi('Consumos')).toContainText(/R\$\s15,00/);
  await expect(kpi('Faturamento de caixa')).toContainText(/R\$\s265,00/);

  await owner.goto(`/${SLUG}/reservas/${code}`);
  const data = owner.locator('[data-field="guest-data"]');
  await expect(data).toContainText('Dados do hóspede (LGPD)');

  const downloading = owner.waitForEvent('download');
  await data.getByRole('link', { name: 'Baixar dados (JSON)' }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe(`dados-hospede-${code}.json`);
  const exported = JSON.parse(await readFile(await download.path(), 'utf8')) as {
    guests: {
      personal: { name: string; cpf: string | null; email: string | null };
      reservations: { code: string; charges: { description: string; amount: number }[] }[];
    }[];
  };
  expect(exported.guests).toHaveLength(1);
  expect(exported.guests[0]!.personal).toMatchObject({
    name: GUEST.name,
    cpf: '52998224725',
    email: GUEST.email,
  });
  expect(exported.guests[0]!.reservations.map((r) => r.code)).toEqual([code]);
  expect(exported.guests[0]!.reservations[0]!.charges).toEqual([
    expect.objectContaining({ description: 'Frigobar', amount: 1500 }),
  ]);

  // Anonimizar pede o nome digitado; a reserva já saiu, então é aceito.
  await data.getByRole('button', { name: 'Anonimizar dados' }).click();
  const dialog = owner.getByRole('dialog', { name: `Anonimizar os dados de ${GUEST.name}?` });
  const confirm = dialog.getByRole('button', { name: 'Anonimizar dados' });
  await expect(confirm).toBeDisabled();
  await dialog.getByLabel('Para confirmar, digite o nome do hóspede').fill(GUEST.name);
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await expect(dialog).toBeHidden();
  await expect(data).toContainText('Os dados pessoais deste hóspede foram anonimizados');
  await expect(owner.getByRole('region', { name: 'Hóspede', exact: true })).toContainText(
    'Hóspede anonimizado',
  );
  await expect(owner.locator('main')).not.toContainText(GUEST.name);
  // Os valores continuam no histórico.
  await expect(owner.getByRole('region', { name: 'Conta', exact: true })).toContainText('Frigobar');

  const { rows } = await db.query<{
    name: string;
    phone: string | null;
    email: string | null;
    cpf_enc: string | null;
    anonymized: boolean;
  }>(
    `select g.name, g.phone, g.email, g.cpf_enc, g.anonymized_at is not null as anonymized
       from guest g join reservation r on r.guest_id = g.id
      where r.tenant_id = $1 and r.code = $2`,
    [tenantId, code],
  );
  expect(rows).toEqual([
    { name: 'Hóspede anonimizado', phone: null, email: null, cpf_enc: null, anonymized: true },
  ]);
});

test('link do pré-check-in vencido: a ficha da reserva avisa e o link dá 404', async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(60_000);
  const de = addDays(today, 5);
  const { reservationId } = await seedReservation(db, tenantId, {
    guest: 'Caio Brandão',
    code: 'VEN234',
    roomId: seed.rooms.r102,
    ratePlanId: seed.plans.superior,
    checkIn: de,
    checkOut: addDays(de, 2),
    nightly: 30000,
  });
  const desk = await open(browser, baseURL, 'desk');
  await desk.goto(`/${SLUG}/reservas/VEN234`);
  const card = desk.locator('[data-field="precheckin"]');
  await card.getByRole('button', { name: 'Gerar link do pré-check-in' }).click();
  const href = await card.getByRole('link', { name: /\/pre-checkin\// }).getAttribute('href');

  await db.query(
    `update pre_checkin set expires_at = now() - interval '1 minute' where reservation_id = $1`,
    [reservationId],
  );
  await desk.reload();
  await expect(card).toContainText(
    'Link vencido. Gere um novo se o hóspede ainda precisar preencher.',
  );
  await expect(card.getByRole('button', { name: 'Gerar novo link' })).toBeVisible();

  const guest = await open(browser, baseURL, null, { mobile: true });
  const response = await guest.goto(href!);
  expect(response?.status()).toBe(404);
});
