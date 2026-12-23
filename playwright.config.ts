import { defineConfig, devices } from '@playwright/test';

import {
  E2E_APP_PORT,
  E2E_PAYMENTS_KEY,
  e2eAppUrl,
  e2eOwnerUrl,
} from './tests/e2e/support/db-urls';

const baseURL = `http://localhost:${E2E_APP_PORT}`;

export default defineConfig({
  testDir: 'tests/e2e',
  testMatch: '**/*.spec.ts',
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: 0,
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : 'list',
  // Sobe o Postgres (embutido ou o do CI), recria o banco phzm_e2e e migra.
  globalSetup: './tests/e2e/support/global-setup.ts',
  use: {
    baseURL,
    locale: 'pt-BR',
    timezoneId: 'America/Sao_Paulo',
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  // Build de produção + start: mais lento para subir, mas testa o que vai ao ar
  // e cada navegação é rápida (o dev server compila rota a rota).
  webServer: {
    command: `pnpm build && pnpm start -p ${E2E_APP_PORT}`,
    url: baseURL,
    reuseExistingServer: false,
    timeout: 300_000,
    stdout: 'ignore',
    stderr: 'pipe',
    env: {
      DATABASE_URL: e2eAppUrl(),
      DATABASE_URL_OWNER: e2eOwnerUrl(),
      BETTER_AUTH_SECRET: 'e2e-secret-e2e-secret-e2e-secret-0123456789',
      BETTER_AUTH_URL: baseURL,
      APP_URL: baseURL,
      // Todos os cadastros dos specs vêm do mesmo IP: o limite real (5/h) quebraria a suíte.
      SIGNUP_LIMIT_PER_HOUR: '1000',
      // Mercado Pago falso em memória (vale no `next start` porque o APP_URL é local). As
      // credenciais reais do `.env` ficam de fora: vazio conta como ausente.
      MP_FAKE: '1',
      MP_CLIENT_ID: '',
      MP_CLIENT_SECRET: '',
      MP_WEBHOOK_SECRET: '',
      MP_TEST_ACCESS_TOKEN: '',
      // Cartão recorrente com o fake do processo (que autoriza o preapproval no primeiro get).
      MP_PLATFORM_CARD_ENABLED: '1',
      PAYMENTS_ENCRYPTION_KEY: E2E_PAYMENTS_KEY,
      // O ical.spec serve o .ics de um servidor http local (vale porque o APP_URL é local).
      ICAL_ALLOW_INSECURE: '1',
      // E-mails no console do `next start` (vale porque o APP_URL é local). O Resend tem
      // precedência: uma chave no `.env` mandaria e-mail de verdade no E2E.
      EMAIL_CONSOLE: '1',
      RESEND_API_KEY: '',
      // Versão `e2e` dos termos, vigente desde ontem (vale porque o APP_URL é local): o reaceite
      // é testado sem depender da data real.
      TERMS_E2E_VERSION: '1',
    },
  },
});
