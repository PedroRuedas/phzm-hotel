# Phzm Hotel

PMS multi-tenant para hotéis (Next.js 16, TypeScript, Postgres 17, Prisma 7, Better Auth).

## Arquitetura

- **Dados de tenant só via `withTenant` (`src/server/db/tenant.ts`).** Ele abre uma transação,
  define `app.tenant_id` e o Postgres filtra cada consulta por RLS forçado (`FORCE ROW LEVEL SECURITY`).
- A aplicação conecta como `phzm_web` (sem superuser, sem `BYPASSRLS`, não é dona de tabela).
  Migrations rodam sempre com um único papel owner.
- Importar `@/server/db/client` só é permitido em `src/server/**`, `src/modules/**` e `tests/**`
  (regra ESLint `no-restricted-imports`).
- Toda tabela nova com `tenant_id` precisa de `ENABLE` + `FORCE ROW LEVEL SECURITY` e da policy
  `tenant_isolation`, com teste de isolamento.
