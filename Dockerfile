# syntax=docker/dockerfile:1
# Imagem única com dois alvos: `web` (padrão, é o último estágio) e `worker`.
# Cada serviço do Railway usa o mesmo build e muda só o comando de início.
# node:24 é igual ao CI e ao `target: node24` do worker (scripts/worker-build.mjs).

# ───────────── deps: instala as dependências (inclui `prisma generate` do postinstall) ─────────────
FROM node:24-slim AS deps
WORKDIR /app
# O node:slim não traz openssl (os engines do Prisma precisam) nem certificados.
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
# A versão do pnpm vem do campo packageManager do package.json.
RUN corepack enable
# O postinstall roda `prisma generate`, que lê prisma.config.ts e o schema: entram antes do install.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY prisma.config.ts ./
COPY prisma ./prisma
RUN pnpm install --frozen-lockfile

# ───────────── build: compila o web (.next) e empacota o worker (dist/worker.js) ─────────────
FROM deps AS build
# Só o build do Next lê estas; ficam gravadas no bundle do cliente. Opcional.
ARG NEXT_PUBLIC_APP_NAME
ENV NEXT_PUBLIC_APP_NAME=$NEXT_PUBLIC_APP_NAME
COPY . .
# Valores fictícios, só neste passo: o build não conecta ao banco, só exige as variáveis.
# Os valores reais entram em tempo de execução, pelo Railway.
RUN DATABASE_URL=postgresql://phzm_web:build@localhost:5432/phzm \
    BETTER_AUTH_SECRET=build-secret-build-secret-build-secret-0123456789 \
    BETTER_AUTH_URL=http://localhost:3000 \
    APP_URL=http://localhost:3000 \
    pnpm build \
 && pnpm worker:build

# ───────────── runtime: base comum, sem root e só com o que precisa para rodar ─────────────
FROM node:24-slim AS runtime
WORKDIR /app
RUN chown node:node /app
# O schema engine do `prisma migrate deploy` (pre-deploy) precisa de openssl; o TLS do banco, de certificados.
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
# node_modules inteiro: o next.config.ts precisa do typescript e o pre-deploy, do CLI do prisma.
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/package.json ./package.json
COPY --from=build --chown=node:node /app/dist ./dist
# Migrations: `node scripts/release.mjs` roda no pre-deploy do worker (.railway/railway.ts).
COPY --from=build --chown=node:node /app/prisma ./prisma
COPY --from=build --chown=node:node /app/prisma.config.ts ./prisma.config.ts
COPY --from=build --chown=node:node /app/scripts/release.mjs ./scripts/release.mjs
# Login phzm_web, criado pelo release.mjs com o tsx (vem no node_modules inteiro).
COPY --from=build --chown=node:node /app/scripts/db-setup.ts /app/scripts/db-setup-cli.ts ./scripts/
USER node

# ───────────── worker: pg-boss, jobs e heartbeat (não escuta porta) ─────────────
FROM runtime AS worker
# Commit da imagem para o `release` do Sentry. No fim do estágio: no `runtime`, o ARG mudaria a
# cada commit e refaria a cópia do node_modules em todo deploy.
ARG GIT_SHA=unknown
ENV SENTRY_RELEASE=$GIT_SHA
CMD ["node", "dist/worker.js"]

# ───────────── web: Next.js. É o último estágio, então é o alvo padrão ─────────────
FROM runtime AS web
COPY --from=build --chown=node:node /app/.next ./.next
COPY --from=build --chown=node:node /app/public ./public
COPY --from=build --chown=node:node /app/next.config.ts ./next.config.ts
COPY --from=build --chown=node:node /app/tsconfig.json ./tsconfig.json
ENV PORT=3000
EXPOSE 3000
# Commit da imagem para o `release` do Sentry. No fim do estágio: no `runtime`, o ARG mudaria a
# cada commit e refaria a cópia do node_modules em todo deploy.
ARG GIT_SHA=unknown
ENV SENTRY_RELEASE=$GIT_SHA
# Equivale a `pnpm start` (next start), sem depender do corepack em tempo de execução.
# O Next lê a PORT e escuta em 0.0.0.0.
CMD ["node_modules/.bin/next", "start"]
