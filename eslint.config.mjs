import { defineConfig, globalIgnores } from 'eslint/config';
import nextVitals from 'eslint-config-next/core-web-vitals';
import nextTs from 'eslint-config-next/typescript';

const clientPath = {
  name: '@/server/db/client',
  message:
    'Use withTenant (src/server/db/tenant.ts). O client cru só é permitido em src/server/** e src/modules/**.',
};
const ownerPath = {
  name: '@/server/db/owner',
  allowTypeImports: true,
  message:
    'A conexão owner (entre tenants) só é permitida no worker (job de expiração e encerramento) e nos testes; módulos só importam o tipo.',
};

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
          paths: [clientPath, ownerPath],
        },
      ],
    },
  },
  {
    files: ['src/server/**', 'src/modules/**', 'tests/**'],
    rules: { 'no-restricted-imports': 'off' },
  },
  // A conexão owner enxerga todos os tenants: fora do worker e dos testes, só o tipo.
  {
    files: ['src/server/**', 'src/modules/**'],
    rules: { 'no-restricted-imports': ['error', { paths: [ownerPath] }] },
  },
  // Os jobs de expiração, de renovação dos tokens do MP, de varredura dos pagamentos e da
  // assinatura (billing-tick), a sincronização dos calendários, o expurgo dos documentos, a
  // retenção dos hóspedes, o envio das mensagens, os lembretes, o envio das fichas à FNRH e a
  // importação dos pré-check-ins do gov.br abrem a conexão owner (só para descobrir os hotéis). A
  // atualização dos domínios da FNRH também escreve por ela a tabela global `fnrh_domain`.
  {
    files: [
      'src/worker/jobs/billing-tick.ts',
      'src/worker/jobs/expire-reservations.ts',
      'src/worker/jobs/refresh-mp-tokens.ts',
      'src/worker/jobs/payments-sweep.ts',
      'src/worker/jobs/ical-sync.ts',
      'src/worker/jobs/documents-purge.ts',
      'src/worker/jobs/guests-retention.ts',
      'src/worker/jobs/messages-send.ts',
      'src/worker/jobs/messages-reminders.ts',
      'src/worker/jobs/fnrh-submit.ts',
      'src/worker/jobs/fnrh-domains-refresh.ts',
      'src/worker/jobs/fnrh-import-precheckins.ts',
      'src/worker/index.ts',
    ],
    rules: { 'no-restricted-imports': ['error', { paths: [clientPath] }] },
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
    // Cópias de trabalho dos agentes (git worktrees) não fazem parte deste checkout.
    '.claude/**',
  ]),
]);

export default eslintConfig;
