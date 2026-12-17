import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  async headers() {
    const securityHeaders = [
      { key: 'X-Frame-Options', value: 'DENY' },
      { key: 'X-Content-Type-Options', value: 'nosniff' },
      { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
      { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
    ];
    if (process.env.NODE_ENV === 'production') {
      securityHeaders.push({
        key: 'Strict-Transport-Security',
        value: 'max-age=31536000; includeSubDomains',
      });
    }
    return [
      { source: '/:path*', headers: securityHeaders },
      { source: '/convite/:path*', headers: [{ key: 'Referrer-Policy', value: 'no-referrer' }] },
      // O token do pré-check-in é a credencial do link: não vaza para outros sites.
      {
        source: '/pre-checkin/:path*',
        headers: [{ key: 'Referrer-Policy', value: 'no-referrer' }],
      },
    ];
  },
  // cacheComponents (e partialPrefetching, que depende dele) ficam DESLIGADOS de
  // propósito: todas as telas do app são por usuário e leem headers() para a sessão.
  // Com eles ligados, cada leitura de sessão exigiria um <Suspense> só para o build
  // passar, e notFound()/forbidden() lançados depois do início do streaming saem com
  // HTTP 200 em vez de 404/403. Revisitar quando houver páginas públicas cacheáveis.
  experimental: {
    // Habilita forbidden() + src/app/forbidden.tsx (403 em pt-BR).
    authInterrupts: true,
  },
  turbopack: {
    rules: {
      '*.css': {
        condition: { not: { path: '**/*.module.css' } },
        loaders: ['@tailwindcss/turbopack'],
        as: '*.css',
      },
    },
  },
};

export default nextConfig;
