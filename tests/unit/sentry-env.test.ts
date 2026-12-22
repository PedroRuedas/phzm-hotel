import { describe, expect, it } from 'vitest';

import { sentryRuntimeOptions } from '@/server/observability/sentry-env';

const env = (values: Record<string, string>): NodeJS.ProcessEnv => values as NodeJS.ProcessEnv;

describe('sentryRuntimeOptions', () => {
  it('APP_ENV vence RAILWAY_ENVIRONMENT_NAME e NODE_ENV', () => {
    const options = sentryRuntimeOptions(
      env({ APP_ENV: 'production', RAILWAY_ENVIRONMENT_NAME: 'staging', NODE_ENV: 'production' }),
    );
    expect(options.environment).toBe('production');
  });

  it('sem APP_ENV usa RAILWAY_ENVIRONMENT_NAME; sem os dois, NODE_ENV', () => {
    expect(
      sentryRuntimeOptions(env({ RAILWAY_ENVIRONMENT_NAME: 'staging', NODE_ENV: 'production' }))
        .environment,
    ).toBe('staging');
    expect(sentryRuntimeOptions(env({ NODE_ENV: 'development' })).environment).toBe('development');
  });

  it('SENTRY_RELEASE vence RAILWAY_GIT_COMMIT_SHA', () => {
    const options = sentryRuntimeOptions(
      env({ SENTRY_RELEASE: 'abc123', RAILWAY_GIT_COMMIT_SHA: 'zzz' }),
    );
    expect(options.release).toBe('abc123');
  });

  it('sem SENTRY_RELEASE usa RAILWAY_GIT_COMMIT_SHA', () => {
    expect(sentryRuntimeOptions(env({ RAILWAY_GIT_COMMIT_SHA: 'zzz' })).release).toBe('zzz');
  });

  it("SENTRY_RELEASE 'unknown' (build sem GIT_SHA) vira undefined", () => {
    expect(sentryRuntimeOptions(env({ SENTRY_RELEASE: 'unknown' })).release).toBeUndefined();
  });

  it("SENTRY_RELEASE 'unknown' volta para RAILWAY_GIT_COMMIT_SHA (imagem montada no Railway)", () => {
    expect(
      sentryRuntimeOptions(env({ SENTRY_RELEASE: 'unknown', RAILWAY_GIT_COMMIT_SHA: 'zzz' }))
        .release,
    ).toBe('zzz');
  });

  it('valores em branco contam como ausentes', () => {
    const options = sentryRuntimeOptions(
      env({ APP_ENV: ' ', SENTRY_RELEASE: '', NODE_ENV: 'production' }),
    );
    expect(options.environment).toBe('production');
    expect(options.release).toBeUndefined();
  });
});
