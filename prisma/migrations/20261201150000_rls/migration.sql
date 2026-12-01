-- ---------------------------------------------------------------------------
-- RLS forçado por tenant. O contexto vem de `app.tenant_id`, definido por
-- `withTenant` (src/server/db/tenant.ts) com set_config(..., true) dentro da
-- transação. Sem contexto, current_setting(..., true) devolve NULL/'' e nenhuma
-- linha é visível. Toda tabela futura com tenant_id deve repetir este padrão.
-- ---------------------------------------------------------------------------

-- audit_log
ALTER TABLE "audit_log" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "audit_log" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "audit_log"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- tenant (a chave do tenant é o próprio id)
ALTER TABLE "tenant" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "tenant" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "tenant"
  USING (id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- FORCE também vale para o dono, e o dono não é superuser em produção. A função
-- SECURITY DEFINER abaixo roda como dono, então ele precisa enxergar `tenant`
-- para resolver o slug. A policy vale só para o papel dono (o papel da
-- migration), nunca para phzm_app.
CREATE POLICY owner_slug_lookup ON "tenant" FOR SELECT TO CURRENT_USER USING (true);

-- Resolve slug -> tenant id para fluxos sem sessão (login, página pública).
CREATE OR REPLACE FUNCTION public.tenant_id_by_slug(p_slug text)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT id FROM public.tenant WHERE slug = p_slug
$$;

REVOKE ALL ON FUNCTION public.tenant_id_by_slug(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tenant_id_by_slug(text) TO phzm_app;

-- ---------------------------------------------------------------------------
-- Privilégios padrão para tabelas futuras, repetidos de forma explícita.
-- ATENÇÃO: ALTER DEFAULT PRIVILEGES vale só para objetos criados pelo papel
-- indicado. As migrations devem SEMPRE rodar com um único papel owner; rodar
-- uma migration com outro papel deixaria a tabela nova sem grants para phzm_app.
-- ---------------------------------------------------------------------------
ALTER DEFAULT PRIVILEGES FOR ROLE CURRENT_USER IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO phzm_app;
ALTER DEFAULT PRIVILEGES FOR ROLE CURRENT_USER IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO phzm_app;
