// Variáveis de ambiente de teste para o projeto de integração. O `db` lê
// DATABASE_URL, então ela aponta para o papel da aplicação (phzm_web).
process.env.DATABASE_URL = process.env.TEST_DATABASE_APP_URL ?? process.env.DATABASE_URL ?? '';
process.env.DATABASE_URL_OWNER =
  process.env.TEST_DATABASE_OWNER_URL ?? process.env.DATABASE_URL_OWNER ?? '';
process.env.BETTER_AUTH_SECRET = 'test-secret-test-secret-test-secret-0123456789';
process.env.BETTER_AUTH_URL = 'http://localhost:3000';
process.env.APP_URL = 'http://localhost:3000';
