import { expect, type Page } from '@playwright/test';

/** Controles conferidos por padrão: campos, listas e botões visíveis do conteúdo. */
const DEFAULT_CONTROLS =
  'main input:not([type=hidden]):visible, main select:visible, main button:visible';

/**
 * Sem rolagem horizontal e com alvos de toque de 44 px nos controles do conteúdo (caixa de
 * seleção e rádio: o rótulo em volta, que é o alvo de verdade). O viewport (390×844) quem
 * define é o teste. `controls` troca o seletor dos controles conferidos.
 */
export async function expectMobileFriendly(
  page: Page,
  opts: { controls?: string } = {},
): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, 'rolagem horizontal').toBeLessThanOrEqual(0);
  const controls = page.locator(opts.controls ?? DEFAULT_CONTROLS);
  const count = await controls.count();
  expect(count).toBeGreaterThan(0);
  for (let i = 0; i < count; i++) {
    const control = controls.nth(i);
    const type = await control.getAttribute('type');
    const target =
      type === 'checkbox' || type === 'radio'
        ? control.locator('xpath=ancestor::label[1]')
        : control;
    const box = await target.boundingBox();
    expect(box, `controle ${i} sem caixa`).not.toBeNull();
    expect(box!.height, `controle ${i} com menos de 44px`).toBeGreaterThanOrEqual(44);
  }
}
