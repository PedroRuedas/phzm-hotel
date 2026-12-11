-- oauth_state: privilégios mínimos (manual; o Prisma não modela grants nem policies).
--
-- 1) O dono (papel da migration) apaga linhas de qualquer hotel: a limpeza de um hotel
--    precisa disso, e com FORCE RLS sem policy de DELETE o dono não apagava nada fora de
--    superuser. Vale só para o dono, nunca para phzm_app.
CREATE POLICY owner_delete_state ON "oauth_state" FOR DELETE TO CURRENT_USER USING (true);

-- 2) A aplicação só cria o state e apaga os usados ou vencidos do próprio hotel (RLS
--    `tenant_isolation`). Ler o `state`/`code_verifier` ou marcar o uso é só pela função
--    `consume_oauth_state` (SECURITY DEFINER). O DELETE filtrado precisa ler as colunas do
--    filtro, então elas (e só elas) continuam legíveis.
REVOKE SELECT, UPDATE ON "oauth_state" FROM phzm_app;
GRANT SELECT ("tenant_id", "expires_at", "used_at") ON "oauth_state" TO phzm_app;
