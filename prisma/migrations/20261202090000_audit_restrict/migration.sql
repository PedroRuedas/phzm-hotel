-- audit_log é append-only: nenhuma exclusão em cascata (organization -> tenant -> audit_log)
-- pode apagá-lo. Ações referenciais rodam como dono da tabela e ignoram RLS e o REVOKE,
-- por isso a garantia precisa estar na própria FK.
-- Regra para as próximas fases: tabelas de negócio referenciam tenant com RESTRICT.
ALTER TABLE "audit_log" DROP CONSTRAINT "audit_log_tenant_id_fkey";
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_tenant_id_fkey"
  FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
