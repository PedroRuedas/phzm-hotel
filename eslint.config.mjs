import { defineConfig, globalIgnores } from 'eslint/config';
import nextVitals from 'eslint-config-next/core-web-vitals';
import nextTs from 'eslint-config-next/typescript';

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Dados de tenant só via withTenant (src/server/db/tenant.ts): o client cru
  // não pode ser importado fora do servidor, dos módulos e dos testes.
  {
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@/server/db/client',
              message:
                'Use withTenant (src/server/db/tenant.ts). O client cru só é permitido em src/server/** e src/modules/**.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['src/server/**', 'src/modules/**', 'tests/**'],
    rules: { 'no-restricted-imports': 'off' },
  },
  // O heartbeat e a purga só tocam tabelas globais (worker_heartbeat, rate_limit_hit; sem
  // tenant). Jobs com dados de tenant devem usar withTenant, então o resto de src/worker
  // segue restrito.
  {
    files: ['src/worker/jobs/heartbeat.ts', 'src/worker/jobs/purge-rate-limit.ts'],
    rules: { 'no-restricted-imports': 'off' },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    '.next/**',
    'dist/**',
    'out/**',
    'build/**',
    'next-env.d.ts',
  ]),
]);

export default eslintConfig;
