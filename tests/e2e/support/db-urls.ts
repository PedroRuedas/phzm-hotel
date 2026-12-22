import os from 'node:os';
import path from 'node:path';

/**
 * Endereços do banco do E2E. Determinísticos, porque o `webServer` do Playwright
 * sobe ANTES do globalSetup: a configuração já precisa saber a DATABASE_URL.
 * O servidor só conecta no primeiro request, quando o globalSetup já migrou.
 */
export const E2E_PG_PORT = 54330;
export const E2E_DB = 'phzm_e2e';
/** Mesma senha do projeto de integração: phzm_web é um papel do cluster inteiro. */
export const E2E_APP_PASSWORD = 'phzm_web_test';
export const E2E_APP_PORT = 3100;
/** Chave de cifra (32 bytes em base64) do servidor do E2E; os specs selam tokens com ela. */
export const E2E_PAYMENTS_KEY = 'ZTJlLWNoYXZlLWRlLXRlc3RlLTMyLWJ5dGVzLW9rISE=';
/** Segredo do app Meta do servidor do E2E; os specs assinam o webhook do WhatsApp com ele. */
export const E2E_WA_SECRET = 'e2e-whatsapp-app-secret';
/**
 * Diretório do storage em disco do E2E, visto pelo servidor e pelos specs (o `MemoryStorage`
 * é por processo). Criado no globalSetup.
 */
export const E2E_STORAGE_DIR = path.join(os.tmpdir(), 'phzm-e2e-uploads');

function withDatabase(url: string, database: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

/** URL de administração (superuser): TEST_DATABASE_URL no CI, senão o Postgres embutido. */
export function e2eAdminUrl(): string {
  return (
    process.env.TEST_DATABASE_URL ??
    `postgres://postgres:postgres@localhost:${E2E_PG_PORT}/postgres`
  );
}

export function e2eOwnerUrl(): string {
  return withDatabase(e2eAdminUrl(), E2E_DB);
}

export function e2eAppUrl(): string {
  const parsed = new URL(e2eOwnerUrl());
  parsed.username = 'phzm_web';
  parsed.password = E2E_APP_PASSWORD;
  return parsed.toString();
}
