-- CreateEnum
CREATE TYPE "price_rule_kind" AS ENUM ('DATE_OVERRIDE', 'HOLIDAY', 'SEASON', 'WEEKEND');

-- CreateTable
CREATE TABLE "rate_plan" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "room_type_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "discount_pct" INTEGER NOT NULL DEFAULT 0,
    "cancellation_policy" JSONB NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "public_visible" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "rate_plan_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "price_rule" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "room_type_id" UUID NOT NULL,
    "kind" "price_rule_kind" NOT NULL,
    "name" TEXT NOT NULL,
    "start_date" DATE,
    "end_date" DATE,
    "weekdays" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
    "amount" INTEGER,
    "pct_adjust" INTEGER,
    "min_stay" INTEGER,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "price_rule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "holiday" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "date" DATE NOT NULL,
    "name" TEXT NOT NULL,

    CONSTRAINT "holiday_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "rate_plan_tenant_id_room_type_id_name_key" ON "rate_plan"("tenant_id", "room_type_id", "name");

-- CreateIndex
CREATE UNIQUE INDEX "rate_plan_tenant_id_id_key" ON "rate_plan"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "price_rule_tenant_id_room_type_id_idx" ON "price_rule"("tenant_id", "room_type_id");

-- CreateIndex
CREATE UNIQUE INDEX "holiday_tenant_id_date_key" ON "holiday"("tenant_id", "date");

-- AddForeignKey
ALTER TABLE "rate_plan" ADD CONSTRAINT "rate_plan_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rate_plan" ADD CONSTRAINT "rate_plan_tenant_id_room_type_id_fkey" FOREIGN KEY ("tenant_id", "room_type_id") REFERENCES "room_type"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "price_rule" ADD CONSTRAINT "price_rule_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "price_rule" ADD CONSTRAINT "price_rule_tenant_id_room_type_id_fkey" FOREIGN KEY ("tenant_id", "room_type_id") REFERENCES "room_type"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "holiday" ADD CONSTRAINT "holiday_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Manual: CHECKs de domínio e RLS forçado por tenant (padrão de 20261201150000_rls).
-- ---------------------------------------------------------------------------

ALTER TABLE "rate_plan" ADD CONSTRAINT "rate_plan_discount_pct_check" CHECK (
  "discount_pct" BETWEEN 0 AND 100
);

-- Exatamente um de amount (preço da noite) e pct_adjust (% sobre a base).
ALTER TABLE "price_rule" ADD CONSTRAINT "price_rule_amount_xor_pct_check" CHECK (
  ("amount" IS NULL) <> ("pct_adjust" IS NULL)
);
ALTER TABLE "price_rule" ADD CONSTRAINT "price_rule_amount_check" CHECK (
  "amount" IS NULL OR "amount" >= 0
);
ALTER TABLE "price_rule" ADD CONSTRAINT "price_rule_pct_adjust_check" CHECK (
  "pct_adjust" IS NULL OR "pct_adjust" >= -100
);
ALTER TABLE "price_rule" ADD CONSTRAINT "price_rule_min_stay_check" CHECK (
  "min_stay" IS NULL OR "min_stay" >= 1
);
-- quoteStay ignora SEASON/DATE_OVERRIDE sem janela completa: o banco não as aceita.
ALTER TABLE "price_rule" ADD CONSTRAINT "price_rule_window_required_check" CHECK (
  "kind" NOT IN ('SEASON', 'DATE_OVERRIDE')
  OR ("start_date" IS NOT NULL AND "end_date" IS NOT NULL)
);
ALTER TABLE "price_rule" ADD CONSTRAINT "price_rule_window_order_check" CHECK (
  "start_date" IS NULL OR "end_date" IS NULL OR "end_date" >= "start_date"
);
-- Dias da semana 0..6 (0 = domingo); WEEKEND sem dias nunca se aplicaria.
ALTER TABLE "price_rule" ADD CONSTRAINT "price_rule_weekdays_check" CHECK (
  "weekdays" IS NOT NULL
  AND "weekdays" <@ ARRAY[0, 1, 2, 3, 4, 5, 6]::INTEGER[]
  AND ("kind" <> 'WEEKEND' OR cardinality("weekdays") > 0)
);

ALTER TABLE "rate_plan" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "rate_plan" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "rate_plan"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE "price_rule" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "price_rule" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "price_rule"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE "holiday" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "holiday" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "holiday"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
