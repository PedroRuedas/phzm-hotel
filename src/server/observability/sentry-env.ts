/** Valor em branco conta como ausente (linha `APP_ENV=` copiada do `.env.example`). */
function value(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Ambiente e commit do Sentry, iguais no web e no worker. Lido direto do ambiente, não do
 * `env.ts`: o monitor sobe mesmo se outra variável estiver errada.
 *
 * - `environment`: `APP_ENV` (VM Oracle) → `RAILWAY_ENVIRONMENT_NAME` → `NODE_ENV`;
 * - `release`: `SENTRY_RELEASE` (gravado na imagem pelo `ARG GIT_SHA`) → `RAILWAY_GIT_COMMIT_SHA`.
 *   `'unknown'` é o padrão do build sem `GIT_SHA` (o Railway monta pelo mesmo Dockerfile sem
 *   passá-lo) e conta como ausente, então a volta para `RAILWAY_GIT_COMMIT_SHA` acontece.
 */
export function sentryRuntimeOptions(env: NodeJS.ProcessEnv): {
  environment: string | undefined;
  release: string | undefined;
} {
  const environment =
    value(env.APP_ENV) ?? value(env.RAILWAY_ENVIRONMENT_NAME) ?? value(env.NODE_ENV);
  const sentryRelease = value(env.SENTRY_RELEASE);
  const release =
    (sentryRelease === 'unknown' ? undefined : sentryRelease) ?? value(env.RAILWAY_GIT_COMMIT_SHA);
  return { environment, release };
}
