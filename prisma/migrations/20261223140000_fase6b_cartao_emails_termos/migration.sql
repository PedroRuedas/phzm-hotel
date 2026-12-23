-- CreateEnum
CREATE TYPE "card_subscription_status" AS ENUM ('PENDING', 'AUTHORIZED', 'PAUSED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "billing_notification_kind" AS ENUM ('DUE_SOON', 'PAST_DUE', 'RESTRICTED', 'SUSPENDED', 'PAYMENT_CONFIRMED', 'CARD_PAYMENT_FAILED', 'CARD_CANCELLED', 'TERMS_UPDATED');

-- CreateEnum
CREATE TYPE "billing_notification_status" AS ENUM ('PENDING', 'SENDING', 'SENT', 'SKIPPED', 'FAILED');

-- CreateEnum
CREATE TYPE "terms_acceptance_source" AS ENUM ('SIGNUP', 'REACCEPT');

-- AlterEnum
ALTER TYPE "subscription_payment_method" ADD VALUE 'CARD_MP';

-- AlterTable
ALTER TABLE "subscription" ADD COLUMN     "card_preapproval_id" UUID;

-- AlterTable
ALTER TABLE "subscription_payment" ADD COLUMN     "provider_authorized_payment_id" TEXT,
ADD COLUMN     "reversal_status" TEXT,
ADD COLUMN     "reversed_at" TIMESTAMPTZ(3);

-- CreateTable
CREATE TABLE "card_preapproval" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "preapproval_id" TEXT NOT NULL,
    "status" "card_subscription_status" NOT NULL,
    "card_plan" "plan_key" NOT NULL,
    "card_cycle" "billing_cycle" NOT NULL,
    "card_amount" INTEGER NOT NULL,
    "card_amount_pending" INTEGER,
    "start_date" TIMESTAMPTZ(3) NOT NULL,
    "next_payment_at" TIMESTAMPTZ(3),
    "init_point" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "authorized_at" TIMESTAMPTZ(3),
    "cancelled_at" TIMESTAMPTZ(3),

    CONSTRAINT "card_preapproval_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billing_notification" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "kind" "billing_notification_kind" NOT NULL,
    "dedupe_key" TEXT NOT NULL,
    "data" JSONB NOT NULL DEFAULT '{}',
    "status" "billing_notification_status" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "locked_until" TIMESTAMPTZ(3),
    "sent_at" TIMESTAMPTZ(3),
    "last_error" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "billing_notification_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "terms_acceptance" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "user_id" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "source" "terms_acceptance_source" NOT NULL,
    "accepted_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "terms_acceptance_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "card_preapproval_preapproval_id_key" ON "card_preapproval"("preapproval_id");

-- CreateIndex
CREATE INDEX "card_preapproval_status_idx" ON "card_preapproval"("status");

-- CreateIndex
CREATE UNIQUE INDEX "billing_notification_tenant_id_dedupe_key_key" ON "billing_notification"("tenant_id", "dedupe_key");

-- CreateIndex
CREATE INDEX "terms_acceptance_tenant_id_accepted_at_idx" ON "terms_acceptance"("tenant_id", "accepted_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "subscription_payment_provider_authorized_payment_id_key" ON "subscription_payment"("provider_authorized_payment_id");

-- AddForeignKey
ALTER TABLE "subscription" ADD CONSTRAINT "subscription_card_preapproval_id_fkey" FOREIGN KEY ("card_preapproval_id") REFERENCES "card_preapproval"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "card_preapproval" ADD CONSTRAINT "card_preapproval_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_notification" ADD CONSTRAINT "billing_notification_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "terms_acceptance" ADD CONSTRAINT "terms_acceptance_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------
-- Fase 6B. O valor novo CARD_MP de subscription_payment_method não é usado por esta migração
-- (ALTER TYPE ... ADD VALUE não pode ser usado na mesma transação).
-- ---------------------------------------------------------------------------

-- Outbox: o billing.notify procura só as linhas PENDING vencidas (fora do Prisma, como em
-- subscription_payment_one_pending_uniq).
CREATE INDEX "billing_notification_pending_idx" ON "billing_notification"("status", "next_attempt_at")
  WHERE "status" = 'PENDING';

-- Backfill do histórico de aceites: uma linha SIGNUP por assinatura com termos aceitos. O usuário
-- é o ator da auditoria `tenant.terms_accepted` mais antiga do hotel; sem ela, o Dono mais antigo;
-- hotel sem ninguém fica sem linha. Roda antes de ligar a RLS de `terms_acceptance`, então o
-- INSERT do dono não precisa de política. `audit_log` tem RLS forçada: a leitura usa uma política
-- temporária, removida logo depois. `subscription` já tem `owner_subscription_lookup`; `member`
-- não tem RLS.
CREATE POLICY owner_backfill_audit ON "audit_log" FOR SELECT TO CURRENT_USER USING (true);

-- backfill:inicio (o teste de schema reexecuta este trecho)
INSERT INTO "terms_acceptance" ("id", "tenant_id", "user_id", "version", "source", "accepted_at")
SELECT gen_random_uuid(), s."tenant_id", who.user_id, s."terms_version", 'SIGNUP',
       COALESCE(s."terms_accepted_at", CURRENT_TIMESTAMP)
  FROM "subscription" s
  CROSS JOIN LATERAL (
    SELECT COALESCE(
      (SELECT a."actor_user_id" FROM "audit_log" a
        WHERE a."tenant_id" = s."tenant_id" AND a."action" = 'tenant.terms_accepted'
          AND a."actor_user_id" IS NOT NULL
        ORDER BY a."created_at", a."id" LIMIT 1),
      (SELECT m."user_id" FROM "member" m
        WHERE m."organization_id" = s."tenant_id" AND m."role" = 'owner'
        ORDER BY m."created_at", m."id" LIMIT 1)
    ) AS user_id
  ) who
 WHERE s."terms_version" IS NOT NULL
   AND who.user_id IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM "terms_acceptance" ta WHERE ta."tenant_id" = s."tenant_id");
-- backfill:fim

DROP POLICY owner_backfill_audit ON "audit_log";

-- ---------------------------------------------------------------------------
-- Isolamento por hotel (RLS ENABLE + FORCE), como nas outras tabelas com tenant_id.
-- Os grants de DML para phzm_app vêm do ALTER DEFAULT PRIVILEGES da migration de RLS.
-- ---------------------------------------------------------------------------
ALTER TABLE "card_preapproval" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "card_preapproval" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "card_preapproval"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE "billing_notification" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "billing_notification" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "billing_notification"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE "terms_acceptance" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "terms_acceptance" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "terms_acceptance"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- Só o dono, nunca phzm_app (padrão owner_*). A lookup e o overview (SECURITY DEFINER), a lista do
-- DUE_SOON e a varredura leem card_preapproval sem contexto de hotel; o billing.notify reserva
-- (SENDING) e libera as linhas do outbox pela conexão owner.
CREATE POLICY owner_card_preapproval_lookup ON "card_preapproval" FOR SELECT TO CURRENT_USER
  USING (true);
CREATE POLICY owner_billing_notification_select ON "billing_notification" FOR SELECT TO CURRENT_USER
  USING (true);
CREATE POLICY owner_billing_notification_update ON "billing_notification" FOR UPDATE TO CURRENT_USER
  USING (true) WITH CHECK (true);

-- terms_acceptance é só inserção para a aplicação (padrão de 20261201160000_audit_append_only):
-- os default privileges deram tudo ao phzm_app.
REVOKE UPDATE, DELETE, TRUNCATE ON "terms_acceptance" FROM phzm_app;
REVOKE UPDATE, DELETE, TRUNCATE ON "terms_acceptance" FROM PUBLIC;

-- Webhook da plataforma, tópico do preapproval: id no MP -> hotel. Devolve só isso; o resto roda
-- em withTenant. Acha também os preapprovals antigos ou cancelados (cobranças tardias).
CREATE OR REPLACE FUNCTION public.subscription_preapproval_lookup(p_preapproval_id text)
RETURNS TABLE (tenant_id uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT c.tenant_id FROM public.card_preapproval c WHERE c.preapproval_id = p_preapproval_id
$$;

REVOKE ALL ON FUNCTION public.subscription_preapproval_lookup(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.subscription_preapproval_lookup(text) TO phzm_app;

-- Lista do administrador da plataforma, agora com o cartão vigente. O retorno muda, então
-- DROP + CREATE (CREATE OR REPLACE não troca as colunas de saída).
DROP FUNCTION public.platform_subscription_overview();
CREATE FUNCTION public.platform_subscription_overview()
RETURNS TABLE (
  tenant_id uuid,
  slug text,
  name text,
  status tenant_status,
  trial_ends_at timestamptz,
  current_period_end timestamptz,
  plan plan_key,
  founder_discount boolean,
  active_rooms int,
  pending_amount int,
  pending_created_at timestamptz,
  card_status text,
  card_amount int,
  card_amount_pending int
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT t.id, t.slug, t.name, t.status, t.trial_ends_at,
         s.current_period_end,
         COALESCE(s.plan, 'POUSADA'::plan_key),
         COALESCE(s.founder_discount, false),
         (SELECT count(*)::int FROM public.room r WHERE r.tenant_id = t.id AND r.active),
         pp.amount,
         pp.created_at,
         cp.status::text,
         cp.card_amount,
         cp.card_amount_pending
    FROM public.tenant t
    LEFT JOIN public.subscription s ON s.tenant_id = t.id
    LEFT JOIN public.card_preapproval cp ON cp.id = s.card_preapproval_id
    LEFT JOIN LATERAL (
      SELECT p.amount, p.created_at FROM public.subscription_payment p
       WHERE p.tenant_id = t.id AND p.status = 'PENDING'
       ORDER BY p.created_at DESC LIMIT 1
    ) pp ON true
   ORDER BY t.name
$$;

REVOKE ALL ON FUNCTION public.platform_subscription_overview() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.platform_subscription_overview() TO phzm_app;

-- Alertas do cartão (6B) no bloco "Alertas de cobrança" do admin. A v2 roda como dono da
-- migration, com RLS forçada em audit_log: só enxerga as ações que a policy
-- owner_subscription_alerts (criada pela 20261223120000) libera. Recriada aqui com a lista
-- ampliada, mesma forma e mesmo papel; a v2 abaixo conta a mesma lista
-- (src/modules/billing/subscription-alerts.ts, conferida pelo fase6b-schema.test.ts).
DROP POLICY IF EXISTS owner_subscription_alerts ON public.audit_log;
CREATE POLICY owner_subscription_alerts ON public.audit_log FOR SELECT TO CURRENT_USER
  USING (
    action IN ('subscription.late_payment', 'subscription.amount_mismatch', 'subscription.reference_mismatch',
               'subscription.double_charge_possible', 'subscription.card_amount_mismatch',
               'subscription.card_late_payment', 'subscription.card_amount_pending',
               'subscription.card_amount_drift', 'subscription.card_payment_reversed',
               'subscription.card_payment_reversal_resolved',
               'subscription.card_foreign_preapproval')
    AND metadata->>'alert' = 'true'
  );

-- A lista do admin lê a v2 (20261223120000_platform_subscription_alerts, que roda antes desta):
-- recriada com as mesmas colunas, o cartão vigente no fim e os alertas do cartão na contagem.
-- O retorno muda, então DROP + CREATE, com os mesmos grants. A v2 lê da v1 acima, que já traz o cartão.
DROP FUNCTION public.platform_subscription_overview_v2();
CREATE FUNCTION public.platform_subscription_overview_v2()
RETURNS TABLE (
  tenant_id uuid,
  slug text,
  name text,
  timezone text,
  status tenant_status,
  trial_ends_at timestamptz,
  current_period_end timestamptz,
  plan plan_key,
  founder_discount boolean,
  active_rooms int,
  pending_amount int,
  pending_created_at timestamptz,
  alert_count int,
  last_alert_action text,
  last_alert_at timestamptz,
  card_status text,
  card_amount int,
  card_amount_pending int
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT o.tenant_id, o.slug, o.name, t.timezone, o.status, o.trial_ends_at,
         o.current_period_end, o.plan, o.founder_discount, o.active_rooms,
         o.pending_amount, o.pending_created_at,
         COALESCE(a.alert_count, 0), a.action, a.created_at,
         o.card_status, o.card_amount, o.card_amount_pending
    FROM public.platform_subscription_overview() o
    JOIN public.tenant t ON t.id = o.tenant_id
    LEFT JOIN LATERAL (
      SELECT count(*) OVER ()::int AS alert_count, l.action, l.created_at
        FROM public.audit_log l
       WHERE l.tenant_id = o.tenant_id
         AND l.action IN ('subscription.late_payment', 'subscription.amount_mismatch', 'subscription.reference_mismatch',
                          'subscription.double_charge_possible', 'subscription.card_amount_mismatch',
                          'subscription.card_late_payment', 'subscription.card_amount_pending',
                          'subscription.card_amount_drift', 'subscription.card_payment_reversed',
                          'subscription.card_payment_reversal_resolved',
                          'subscription.card_foreign_preapproval')
         AND l.metadata->>'alert' = 'true'
         AND l.created_at >= CURRENT_TIMESTAMP - INTERVAL '30 days'
       ORDER BY l.created_at DESC, l.id DESC
       LIMIT 1
    ) a ON true
   ORDER BY o.name
$$;

REVOKE ALL ON FUNCTION public.platform_subscription_overview_v2() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.platform_subscription_overview_v2() TO phzm_app;
