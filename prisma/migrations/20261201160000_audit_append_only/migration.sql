-- ---------------------------------------------------------------------------
-- audit_log é append-only para a aplicação. A LGPD exige trilha confiável de
-- quem acessou dados sensíveis de hóspedes; se o papel da aplicação pudesse
-- alterar ou apagar entradas, uma conta comprometida (ou um bug) apagaria a
-- própria evidência. Por isso phzm_app só pode SELECT e INSERT: o log só cresce.
-- Retenção e expurgo, se necessários, rodam pelo papel owner, fora da aplicação.
--
-- Os grants de DML vieram de GRANT ... ON ALL TABLES (init) e de ALTER DEFAULT
-- PRIVILEGES. Os default privileges só valem para tabelas criadas DEPOIS e não
-- reaplicam nada a audit_log, então o REVOKE abaixo não é desfeito por eles.
-- Cada tabela futura append-only deve repetir este REVOKE.
-- ---------------------------------------------------------------------------
REVOKE UPDATE, DELETE, TRUNCATE ON "audit_log" FROM phzm_app;
REVOKE UPDATE, DELETE, TRUNCATE ON "audit_log" FROM PUBLIC;
