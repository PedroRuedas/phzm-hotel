import { defineConfig, devices } from '@playwright/test';

import {
  E2E_APP_PORT,
  E2E_PAYMENTS_KEY,
  E2E_STORAGE_DIR,
  E2E_WA_SECRET,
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
      PAYMENTS_ENCRYPTION_KEY: E2E_PAYMENTS_KEY,
      // O ical.spec serve o .ics de um servidor http local (vale porque o APP_URL é local).
      ICAL_ALLOW_INSECURE: '1',
      // Fase 5B: WhatsApp e FNRH falsos, documentos no disco num diretório temporário (o
      // disco é visto pelo servidor e pelos specs). As credenciais reais do `.env` ficam de
      // fora: vazio conta como ausente.
      WHATSAPP_FAKE: '1',
      WHATSAPP_APP_SECRET: E2E_WA_SECRET,
      WHATSAPP_PHONE_NUMBER_ID: '',
      WHATSAPP_ACCESS_TOKEN: '',
      WHATSAPP_VERIFY_TOKEN: '',
      FNRH_FAKE: '1',
      FNRH_BASE_URL: '',
      STORAGE_DRIVER: 'disk',
      STORAGE_DIR: E2E_STORAGE_DIR,
      S3_ENDPOINT: '',
      S3_BUCKET: '',
      S3_ACCESS_KEY_ID: '',
      S3_SECRET_ACCESS_KEY: '',
    },
  },
});
