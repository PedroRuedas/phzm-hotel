import { expect, type Page, test } from '@playwright/test';

// O banco phzm_e2e é recriado a cada execução (globalSetup), então slug e e-mail fixos.
const OWNER = {
  name: 'Tereza Ramalho',
  email: 'tereza@suitemar.com.br',
  password: 'senha-forte-123',
  hotel: 'Pousada Brisa do Mar',
};
const SLUG = 'pousada-brisa-do-mar';

/** Hoje em America/Sao_Paulo (o fuso padrão do hotel), como 'YYYY-MM-DD'. */
function todayInSaoPaulo(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

/** Soma dias a uma data 'YYYY-MM-DD' em aritmética UTC (sem fuso do processo). */
function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** A próxima sexta-feira estritamente depois de hoje: nunca cai no passado. */
function nextFriday(): string {
  let d = addDays(todayInSaoPaulo(), 1);
  while (new Date(`${d}T00:00:00Z`).getUTCDay() !== 5) d = addDays(d, 1);
  return d;
}

/** Sem rolagem horizontal e com alvos de toque de 44px nos controles do formulário. */
async function expectMobileFriendly(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, 'rolagem horizontal').toBeLessThanOrEqual(0);
  const controls = page.locator(
    'main form:visible input:not([type=hidden]):not([type=checkbox]):visible, main form select:visible, main form button:visible, main summary:visible',
  );
  const count = await controls.count();
  expect(count).toBeGreaterThan(0);
  for (let i = 0; i < count; i++) {
    const box = await controls.nth(i).boundingBox();
    expect(box, `controle ${i} sem caixa`).not.toBeNull();
    expect(box!.height, `controle ${i} com menos de 44px`).toBeGreaterThanOrEqual(44);
  }
}

test('dono cadastra tipo, quartos e regra de fim de semana e vê o preço na prévia', async ({
  page,
}) => {
  await page.goto('/cadastro');
  await page.getByLabel('Seu nome').fill(OWNER.name);
  await page.getByLabel('E-mail').fill(OWNER.email);
  await page.getByLabel('Senha').fill(OWNER.password);
  await page.getByLabel('Nome da pousada').fill(OWNER.hotel);
  await page.getByRole('checkbox', { name: /Li e aceito/ }).check();
  await page.getByRole('button', { name: 'Criar minha conta' }).click();
  await expect(page).toHaveURL(new RegExp(`/${SLUG}$`));

  // Tudo pelo celular, navegando só pela barra inferior (sem page.goto).
  await page.setViewportSize({ width: 390, height: 844 });
  const bottomBar = page.getByRole('navigation', { name: 'Navegação rápida' });
  await expect(bottomBar.getByText('em breve')).toHaveCount(0);
  // Hoje, Mapa, Reservas e Equipe ocupam a barra; Quartos fica na folha "Mais".
  await expect(bottomBar.getByRole('link', { name: 'Reservas', exact: true })).toBeVisible();
  await bottomBar.getByRole('button', { name: 'Mais' }).click();
  await page
    .getByRole('navigation', { name: 'Mais opções' })
    .getByRole('link', { name: 'Quartos', exact: true })
    .click();
  await expect(page).toHaveURL(new RegExp(`/${SLUG}/quartos$`));
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Quartos');

  // Tipo de quarto: primeiro um preço inválido (erro inline), depois o certo.
  const typeForm = page.getByRole('form', { name: 'Novo tipo de quarto' });
  await typeForm.getByLabel('Nome do tipo').fill('Suíte Mar');
  await typeForm.getByLabel('Diária base').fill('abc');
  await typeForm.getByLabel('Ocupação base').fill('2');
  await typeForm.getByLabel('Ocupação máxima').fill('3');
  await typeForm.getByRole('button', { name: 'Criar tipo' }).click();
  await expect(typeForm.getByText('Informe um valor em reais, como 250,00.')).toBeVisible();
  // O resto do que foi digitado continua no formulário.
  await expect(typeForm.getByLabel('Nome do tipo')).toHaveValue('Suíte Mar');

  await typeForm.getByLabel('Diária base').fill('R$ 250,00');
  await typeForm.getByRole('button', { name: 'Criar tipo' }).click();

  const suite = page.getByRole('region', { name: 'Suíte Mar' });
  await expect(suite).toBeVisible();
  await expect(suite.getByText('2 a 3 pessoas')).toBeVisible();
  await expect(suite.getByText(/R\$\s250,00/)).toBeVisible();

  // Quartos no celular: o formulário precisa continuar usável em 390×844.
  await expectMobileFriendly(page);
  const roomForm = suite.getByRole('form', { name: 'Adicionar quarto em Suíte Mar' });
  for (const name of ['101', '102']) {
    await roomForm.getByLabel('Nome do quarto').fill(name);
    await roomForm.getByRole('button', { name: 'Adicionar quarto' }).click();
    await expect(suite.getByRole('listitem').filter({ hasText: `Quarto ${name}` })).toBeVisible();
    await expect(roomForm.getByLabel('Nome do quarto')).toHaveValue('');
  }
  // Nome repetido: erro no campo, sem perder o que foi digitado.
  await roomForm.getByLabel('Nome do quarto').fill('101');
  await roomForm.getByRole('button', { name: 'Adicionar quarto' }).click();
  await expect(roomForm.getByText('Já existe um quarto com esse nome.')).toBeVisible();

  // Regra de fim de semana, ainda no celular.
  // Tarifas fica atrás do "Mais": folha acessível, Esc fecha e devolve o foco.
  const more = bottomBar.getByRole('button', { name: 'Mais' });
  await more.click();
  const sheet = page.getByRole('dialog', { name: 'Mais opções' });
  await expect(sheet).toBeVisible();
  // O que não coube na barra (Indicadores, Quartos…) vem como link; nada mais fica "em breve".
  await expect(sheet.getByRole('link', { name: 'Quartos' })).toBeVisible();
  await expect(sheet.getByRole('link', { name: 'Indicadores' })).toBeVisible();
  await expect(sheet.getByText('em breve')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(sheet).toBeHidden();
  await expect(more).toBeFocused();
  await more.click();
  const tarifasLink = sheet.getByRole('link', { name: 'Tarifas' });
  expect((await tarifasLink.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await tarifasLink.click();
  await expect(page).toHaveURL(new RegExp(`/${SLUG}/tarifas$`));
  await expect(sheet).toBeHidden();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Tarifas');
  await expect(more).toHaveClass(/text-primary/);
  await expectMobileFriendly(page);
  const ruleForm = page.getByRole('form', { name: 'Nova regra de preço' });
  await ruleForm.getByLabel('Tipo de regra').selectOption('WEEKEND');
  await ruleForm.getByLabel('Nome da regra').fill('Fim de semana');
  await ruleForm.getByLabel('Preço da noite').fill('320');
  await ruleForm.getByRole('button', { name: 'Criar regra' }).click();
  const rules = page.getByRole('list', { name: 'Regras de preço' }).getByRole('listitem');
  await expect(rules).toHaveCount(1);
  await expect(rules.first()).toContainText(/R\$\s320,00 por noite; sexta, sábado/);

  // Prévia: sexta a R$ 320, quarta (dois dias antes) na base de R$ 250.
  const friday = nextFriday();
  const wednesday = addDays(friday, -2);
  await page.goto(`/${SLUG}/tarifas?mes=${friday.slice(0, 7)}`);
  // A página chega por streaming (skeleton antes, conteúdo num nó escondido até a troca):
  // espera o conteúdo ficar visível antes de contar os controles.
  await expect(page.getByRole('form', { name: 'Nova regra de preço' })).toBeVisible();
  await expectMobileFriendly(page);
  await expect(page.locator(`[data-date="${friday}"]`)).toContainText('320');

  await page.setViewportSize({ width: 1280, height: 900 });
  await expect(page.locator(`[data-date="${friday}"]`)).toContainText(/R\$\s320,00/);
  if (wednesday.slice(0, 7) === friday.slice(0, 7)) {
    await expect(page.locator(`[data-date="${wednesday}"]`)).toContainText(/R\$\s250,00/);
  }
  // Cancelar mantém a regra; confirmar a remove.
  const remove = page.getByRole('form', { name: 'Remover regra Fim de semana' });
  await remove.getByRole('button', { name: 'Remover regra Fim de semana' }).click();
  await expect(remove.getByRole('button', { name: 'Confirmar remoção' })).toBeVisible();
  await remove.getByRole('button', { name: 'Cancelar' }).click();
  await expect(rules).toHaveCount(1);
  await expect(remove.getByRole('button', { name: 'Confirmar remoção' })).toHaveCount(0);
  await remove.getByRole('button', { name: 'Remover regra Fim de semana' }).click();
  await remove.getByRole('button', { name: 'Confirmar remoção' }).click();
  await expect(rules).toHaveCount(0);

  await page.goto(`/${SLUG}/quartos`);
  const room = page.getByRole('listitem').filter({ hasText: 'Quarto 101' });
  await room.getByText('Quarto 101', { exact: true }).click();
  const deactivate = room.getByRole('button', { name: 'Desativar quarto' });
  await deactivate.click();
  await room.getByRole('button', { name: 'Cancelar' }).click();
  await expect(deactivate).toBeFocused();
  await deactivate.click();
  await room.getByRole('button', { name: 'Confirmar desativação' }).click();
  await expect(room.getByText('Desativado', { exact: true })).toBeVisible();
  await room.getByRole('button', { name: 'Reativar quarto' }).click();
  await expect(room.getByText('Desativado', { exact: true })).toHaveCount(0);

  // A auditoria registra as ações e funciona no celular.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/${SLUG}/auditoria?action=room`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Auditoria');
  await expect(
    page
      .getByRole('region', { name: 'Registros de auditoria' })
      .getByRole('list')
      .filter({ hasText: 'room.created' }),
  ).toBeVisible();
  await expectMobileFriendly(page);
});
