import { defineRailway, github, postgres, preserve, project, service } from 'railway/iac';

/**
 * Infraestrutura do Phzm Hotel no Railway (substitui railway.json e railway.worker.json, que o
 * Railway deixa de ler em 2027-01-01).
 *
 * Aplicar: `railway link` (escolhe o projeto e o ambiente), `railway config plan` e
 * `railway config apply`. Arquivo de projeto inteiro: um recurso que sair daqui é apagado no
 * próximo apply, então nunca remova o `postgres` sem querer.
 *
 * Variáveis:
 *   - geradas aqui no primeiro apply de cada ambiente e mantidas depois (`secret(...)`);
 *   - referências do Railway (`${{servico.VAR}}`), resolvidas em tempo de execução;
 *   - `preserve()`: o valor é colado no painel e nunca entra no repositório.
 * O domínio gerado pelo Railway (`*.up.railway.app`) não é gerenciado aqui: `railway domain`.
 */

// Só letras e números: a senha entra numa URL de conexão sem precisar de escape.
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
// 43 caracteres base64 decodificam em exatamente 32 bytes (o que o env.ts exige).
const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

const SOURCE = github('PedroRuedas/phzm-hotel', { branch: 'main' });

// Build pelo Dockerfile da raiz: o web usa o último estágio; o worker só troca o comando.
const BUILD = { builder: 'DOCKERFILE', dockerfilePath: 'Dockerfile' } as const;

export default defineRailway(() => {
  const db = postgres('postgres');

  // Conexão do app com o login `phzm_web` (sujeito ao RLS), pela rede privada.
  const appDatabaseUrl =
    'postgresql://phzm_web:${{worker.APP_DB_PASSWORD}}@${{postgres.RAILWAY_PRIVATE_DOMAIN}}:5432/${{postgres.PGDATABASE}}';

  // Valores iguais nos dois serviços: o web é o dono, o worker referencia.
  const shared = {
    DATABASE_URL: appDatabaseUrl,
    BETTER_AUTH_SECRET: '${{web.BETTER_AUTH_SECRET}}',
    PAYMENTS_ENCRYPTION_KEY: '${{web.PAYMENTS_ENCRYPTION_KEY}}',
    APP_URL: '${{web.APP_URL}}',
    BETTER_AUTH_URL: '${{web.APP_URL}}',
    RESEND_API_KEY: '${{web.RESEND_API_KEY}}',
    EMAIL_FROM: 'Phzm Hotel <nao-responda@phzm.com.br>',
    PLATFORM_ADMIN_USER_IDS: '${{web.PLATFORM_ADMIN_USER_IDS}}',
    SENTRY_DSN: '${{web.SENTRY_DSN}}',
  };

  const web = service('web', {
    source: SOURCE,
    build: BUILD,
    deploy: {
      healthcheckPath: '/api/health',
      healthcheckTimeout: 120,
      restartPolicyType: 'ON_FAILURE',
      restartPolicyMaxRetries: 5,
    },
    env: {
      ...shared,
      BETTER_AUTH_SECRET: { generator: '${{secret(48, "' + ALNUM + '")}}' },
      // Cifra tokens do Mercado Pago, CPF/CNPJ, iCal e documentos. Guarde uma cópia fora do
      // Railway: perder esta chave torna esses dados ilegíveis.
      PAYMENTS_ENCRYPTION_KEY: { generator: '${{secret(43, "' + BASE64 + '")}}' },
      // Trocar por https://phzm.com.br quando o domínio próprio estiver ligado.
      APP_URL: 'https://${{RAILWAY_PUBLIC_DOMAIN}}',
      BETTER_AUTH_URL: '${{APP_URL}}',
      RESEND_API_KEY: preserve(),
      PLATFORM_ADMIN_USER_IDS: preserve(),
      SENTRY_DSN: preserve(),
    },
  });

  const worker = service('worker', {
    source: SOURCE,
    build: BUILD,
    deploy: {
      startCommand: 'node dist/worker.js',
      // Migrations e o login `phzm_web` (scripts/release.mjs). Se falhar, o deploy é cancelado.
      preDeployCommand: ['node scripts/release.mjs'],
      restartPolicyType: 'ON_FAILURE',
      restartPolicyMaxRetries: 10,
    },
    env: {
      ...shared,
      // Dono do schema: migrations e pg-boss. Nunca no web (decisão D9).
      DATABASE_URL_OWNER: db.env.DATABASE_URL,
      // Senha do login `phzm_web`, aplicada pelo pre-deploy a cada deploy.
      APP_DB_PASSWORD: { generator: '${{secret(32, "' + ALNUM + '")}}' },
    },
  });

  return project('phzm-hotel', { resources: [db, web, worker] });
});
