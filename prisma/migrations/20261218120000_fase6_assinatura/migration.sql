-- CreateEnum
CREATE TYPE "plan_key" AS ENUM ('ESSENCIAL', 'POUSADA', 'HOTEL');

-- CreateEnum
CREATE TYPE "billing_cycle" AS ENUM ('MONTHLY', 'YEARLY');

-- CreateEnum
CREATE TYPE "billing_document_type" AS ENUM ('CPF', 'CNPJ');

-- CreateEnum
CREATE TYPE "subscription_payment_method" AS ENUM ('PIX_MP', 'MANUAL');

-- CreateEnum
CREATE TYPE "subscription_payment_status" AS ENUM ('PENDING', 'APPROVED', 'EXPIRED', 'CANCELLED');

-- CreateTable
CREATE TABLE "subscription" (
    "tenant_id" UUID NOT NULL,
    "plan" "plan_key" NOT NULL DEFAULT 'POUSADA',
    "billing_cycle" "billing_cycle" NOT NULL DEFAULT 'MONTHLY',
    "current_period_end" TIMESTAMPTZ(3),
    "founder_discount" BOOLEAN NOT NULL DEFAULT false,
    "billing_document_enc" TEXT,
    "billing_document_type" "billing_document_type",
    "onboarding_dismissed_at" TIMESTAMPTZ(3),
    "terms_version" TEXT,
    "terms_accepted_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "subscription_pkey" PRIMARY KEY ("tenant_id")
);

-- CreateTable
CREATE TABLE "subscription_payment" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "plan" "plan_key" NOT NULL,
    "billing_cycle" "billing_cycle" NOT NULL,
    "amount" INTEGER NOT NULL,
    "period_start" TIMESTAMPTZ(3),
    "period_end" TIMESTAMPTZ(3),
    "method" "subscription_payment_method" NOT NULL,
    "status" "subscription_payment_status" NOT NULL DEFAULT 'PENDING',
    "provider_payment_id" TEXT,
    "qr_code" TEXT,
    "qr_code_base64" TEXT,
    "expires_at" TIMESTAMPTZ(3),
    "approved_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "subscription_payment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "subscription_payment_provider_payment_id_key" ON "subscription_payment"("provider_payment_id");

-- CreateIndex
CREATE INDEX "subscription_payment_tenant_id_created_at_idx" ON "subscription_payment"("tenant_id", "created_at");

-- AddForeignKey
ALTER TABLE "subscription" ADD CONSTRAINT "subscription_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subscription_payment" ADD CONSTRAINT "subscription_payment_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------
-- Fase 6A: no máximo uma cobrança PENDING por hotel (fora do Prisma, como em sync_conflict).
-- ---------------------------------------------------------------------------
CREATE UNIQUE INDEX "subscription_payment_one_pending_uniq" ON "subscription_payment"("tenant_id")
  WHERE "status" = 'PENDING';

-- O dono (papel da migration, sem superuser em produção) precisa enxergar os quartos sem
-- contexto de hotel: o backfill abaixo e `platform_subscription_overview` contam os ativos.
-- Só o dono, nunca phzm_app (mesmo padrão de `owner_slug_lookup` em `tenant`).
CREATE POLICY owner_room_count ON "room" FOR SELECT TO CURRENT_USER USING (true);

-- Backfill: uma assinatura por hotel que já existe, no menor plano que cabe nos quartos ativos
-- (mesma regra de `smallestPlanFor`, em src/modules/billing/plans.ts), sem período pago.
-- Roda antes de ligar a RLS de `subscription`, então o INSERT do dono não precisa de política.
-- backfill:inicio (o teste de schema reexecuta este trecho)
INSERT INTO "subscription" ("tenant_id", "plan", "updated_at")
SELECT t."id",
       CASE
         WHEN r.active_rooms <= 10 THEN 'ESSENCIAL'::"plan_key"
         WHEN r.active_rooms <= 25 THEN 'POUSADA'::"plan_key"
         ELSE 'HOTEL'::"plan_key"
       END,
       CURRENT_TIMESTAMP
  FROM "tenant" t
  CROSS JOIN LATERAL (
    SELECT count(*)::int AS active_rooms FROM "room" rm WHERE rm."tenant_id" = t."id" AND rm."active"
  ) r
 WHERE NOT EXISTS (SELECT 1 FROM "subscription" s WHERE s."tenant_id" = t."id");
-- backfill:fim

-- ---------------------------------------------------------------------------
-- Isolamento por hotel (RLS ENABLE + FORCE), como nas outras tabelas com tenant_id.
-- Os grants de DML para phzm_app vêm do ALTER DEFAULT PRIVILEGES da migration de RLS.
-- ---------------------------------------------------------------------------
ALTER TABLE "subscription" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "subscription" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "subscription"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE "subscription_payment" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "subscription_payment" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "subscription_payment"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- As funções SECURITY DEFINER abaixo rodam como dono e leem sem contexto de hotel.
CREATE POLICY owner_subscription_lookup ON "subscription" FOR SELECT TO CURRENT_USER USING (true);
CREATE POLICY owner_subscription_payment_lookup ON "subscription_payment" FOR SELECT TO CURRENT_USER
  USING (true);

-- Webhook da plataforma (D9): id do pagamento no MP -> hotel e id da cobrança. Devolve só isso;
-- o resto roda em withTenant.
CREATE OR REPLACE FUNCTION public.subscription_payment_lookup(p_provider_id text)
RETURNS TABLE (tenant_id uuid, id uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT p.tenant_id, p.id FROM public.subscription_payment p WHERE p.provider_payment_id = p_provider_id
$$;

REVOKE ALL ON FUNCTION public.subscription_payment_lookup(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.subscription_payment_lookup(text) TO phzm_app;

-- Lista do administrador da plataforma (D9). Sem dado pessoal além do nome do hotel. A rota
-- confere PLATFORM_ADMIN_EMAILS antes de chamar. Hotel sem assinatura conta como POUSADA (D5).
CREATE OR REPLACE FUNCTION public.platform_subscription_overview()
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
  pending_created_at timestamptz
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
         pp.created_at
    FROM public.tenant t
    LEFT JOIN public.subscription s ON s.tenant_id = t.id
    LEFT JOIN LATERAL (
      SELECT p.amount, p.created_at FROM public.subscription_payment p
       WHERE p.tenant_id = t.id AND p.status = 'PENDING'
       ORDER BY p.created_at DESC LIMIT 1
    ) pp ON true
   ORDER BY t.name
$$;

REVOKE ALL ON FUNCTION public.platform_subscription_overview() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.platform_subscription_overview() TO phzm_app;
