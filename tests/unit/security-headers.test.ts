import { getPathMatch } from 'next/dist/shared/lib/router/utils/path-match';
import { afterEach, expect, it, vi } from 'vitest';

import nextConfig from '../../next.config';

async function headersFor(path: string) {
  const rules = await nextConfig.headers!();
  return new Map(
    rules
      .filter(({ source }) => getPathMatch(source)(path))
      .flatMap(({ headers }) => headers.map(({ key, value }) => [key, value] as const)),
  );
}

afterEach(() => vi.unstubAllEnvs());

it('protege páginas gerais, inclusive a reserva e o pagamento, contra iframe externo', async () => {
  vi.stubEnv('NODE_ENV', 'production');
  for (const path of [
    '/',
    '/hotel/configuracoes',
    '/reservar/hotel',
    '/reservar/hotel/r/token',
    '/reservar/hotel/widget/outro',
  ]) {
    const headers = await headersFor(path);
    expect(headers.get('X-Frame-Options')).toBe('DENY');
    expect(headers.get('Content-Security-Policy')?.split('; ')).toEqual([
      "default-src 'self'",
      "base-uri 'self'",
      "form-action 'self'",
      "object-src 'none'",
      "frame-ancestors 'none'",
      "img-src 'self' data: blob:",
      "font-src 'self' data:",
      "style-src 'self' 'unsafe-inline'",
      "script-src 'self' 'unsafe-inline'",
      "connect-src 'self' https://*.ingest.sentry.io https://*.ingest.us.sentry.io https://*.ingest.de.sentry.io",
    ]);
    expect(headers.get('Strict-Transport-Security')).toBe('max-age=31536000; includeSubDomains');
  }
});

it('somente a rota do widget admite iframe, preservando as outras diretivas', async () => {
  const normal = await headersFor('/reservar/hotel');
  for (const path of ['/reservar/hotel/widget', '/reservar/hotel/widget/']) {
    const headers = await headersFor(path);
    expect(headers.has('X-Frame-Options')).toBe(false);
    expect(headers.get('Content-Security-Policy')).toBe(
      normal.get('Content-Security-Policy')?.replace("frame-ancestors 'none'", 'frame-ancestors *'),
    );
  }
});

it('permite unsafe-eval só fora da produção', async () => {
  vi.stubEnv('NODE_ENV', 'development');
  expect((await headersFor('/')).get('Content-Security-Policy')).toContain("'unsafe-eval'");
});
