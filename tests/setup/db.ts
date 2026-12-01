export function ownerUrl(): string {
  const url = process.env.TEST_DATABASE_OWNER_URL;
  if (!url) {
    throw new Error(
      'TEST_DATABASE_OWNER_URL não definida. Rode via `pnpm test:int` (o global setup define a variável).',
    );
  }
  return url;
}

/** URL do papel da aplicação (`phzm_web`), sem superuser e sem BYPASSRLS. */
export function appUrl(): string {
  const url = process.env.TEST_DATABASE_APP_URL;
  if (!url) {
    throw new Error(
      'TEST_DATABASE_APP_URL não definida. Rode via `pnpm test:int` (o global setup define a variável).',
    );
  }
  return url;
}
