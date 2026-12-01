-- Cria o login da aplicação (`phzm_web`). Caminho manual documentado; os testes
-- usam o equivalente em scripts/db-setup.ts (ensureAppLogin).
--
-- Rode como owner, ANTES ou DEPOIS das migrations (o papel de grupo `phzm_app`
-- é criado pela migration init; este script o cria se ainda não existir):
--
--   psql "$DATABASE_URL_OWNER" -v app_password='SENHA_FORTE' -f scripts/db-setup.sql

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'phzm_app') THEN
    CREATE ROLE phzm_app NOLOGIN NOSUPERUSER NOBYPASSRLS;
  END IF;
END
$$;

SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'phzm_web') AS web_exists \gset

\if :web_exists
  ALTER ROLE phzm_web LOGIN PASSWORD :'app_password' NOSUPERUSER NOBYPASSRLS;
\else
  CREATE ROLE phzm_web LOGIN PASSWORD :'app_password' IN ROLE phzm_app NOSUPERUSER NOBYPASSRLS;
\endif

GRANT phzm_app TO phzm_web;
