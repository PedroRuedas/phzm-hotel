import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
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
        loaders: ['@tailwindcss/turbopack'],
        as: '*.css',
      },
    },
  },
};

export default nextConfig;
