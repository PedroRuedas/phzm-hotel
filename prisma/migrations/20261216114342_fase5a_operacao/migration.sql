-- CreateEnum
CREATE TYPE "housekeeping_source" AS ENUM ('MANUAL', 'CHECKOUT');

-- AlterTable
ALTER TABLE "guest" ADD COLUMN     "anonymized_at" TIMESTAMPTZ(3),
ADD COLUMN     "birth_date" DATE,
ADD COLUMN     "city_code" TEXT,
ADD COLUMN     "city_name" TEXT,
ADD COLUMN     "complement" TEXT,
ADD COLUMN     "district" TEXT,
ADD COLUMN     "document_number_enc" TEXT,
ADD COLUMN     "document_type" TEXT,
ADD COLUMN     "gender" TEXT,
ADD COLUMN     "guardian_document_enc" TEXT,
ADD COLUMN     "nationality_country" TEXT,
ADD COLUMN     "nationality_type" TEXT,
ADD COLUMN     "number" TEXT,
ADD COLUMN     "residence_country" TEXT,
ADD COLUMN     "social_name" TEXT,
ADD COLUMN     "state" TEXT,
ADD COLUMN     "street" TEXT,
ADD COLUMN     "zip_code" TEXT;

-- AlterTable
ALTER TABLE "payment" ADD COLUMN     "approved_at" TIMESTAMPTZ(3);

-- AlterTable
ALTER TABLE "reservation" ADD COLUMN     "pending_balance" INTEGER,
ADD COLUMN     "pending_reason" TEXT,
ADD COLUMN     "transport_mode" TEXT,
ADD COLUMN     "travel_reason" TEXT;

-- CreateTable
CREATE TABLE "folio_item" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "reservation_id" UUID NOT NULL,
    "stay_id" UUID,
    "description" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "unit_price" INTEGER NOT NULL,
    "amount" INTEGER NOT NULL,
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "voided_at" TIMESTAMPTZ(3),
    "voided_by" TEXT,
    "void_reason" TEXT,

    CONSTRAINT "folio_item_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "housekeeping_event" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "room_id" UUID NOT NULL,
    "from" "housekeeping_status" NOT NULL,
    "to" "housekeeping_status" NOT NULL,
    "reason" TEXT,
    "source" "housekeeping_source" NOT NULL,
    "actor_user_id" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "housekeeping_event_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pre_checkin" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "reservation_id" UUID NOT NULL,
    "token_hash" TEXT NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "submitted_at" TIMESTAMPTZ(3),
    "consent_version" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pre_checkin_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "folio_item_tenant_id_reservation_id_idx" ON "folio_item"("tenant_id", "reservation_id");

-- CreateIndex
CREATE INDEX "housekeeping_event_tenant_id_room_id_created_at_idx" ON "housekeeping_event"("tenant_id", "room_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "pre_checkin_reservation_id_key" ON "pre_checkin"("reservation_id");

-- CreateIndex
CREATE UNIQUE INDEX "pre_checkin_token_hash_key" ON "pre_checkin"("token_hash");

-- AddForeignKey
ALTER TABLE "folio_item" ADD CONSTRAINT "folio_item_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "folio_item" ADD CONSTRAINT "folio_item_tenant_id_reservation_id_fkey" FOREIGN KEY ("tenant_id", "reservation_id") REFERENCES "reservation"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "folio_item" ADD CONSTRAINT "folio_item_tenant_id_stay_id_fkey" FOREIGN KEY ("tenant_id", "stay_id") REFERENCES "stay"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "housekeeping_event" ADD CONSTRAINT "housekeeping_event_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "housekeeping_event" ADD CONSTRAINT "housekeeping_event_tenant_id_room_id_fkey" FOREIGN KEY ("tenant_id", "room_id") REFERENCES "room"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pre_checkin" ADD CONSTRAINT "pre_checkin_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pre_checkin" ADD CONSTRAINT "pre_checkin_tenant_id_reservation_id_fkey" FOREIGN KEY ("tenant_id", "reservation_id") REFERENCES "reservation"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Fase 5A: isolamento por hotel (RLS ENABLE + FORCE), como nas tabelas da Fase 4.
-- ---------------------------------------------------------------------------
ALTER TABLE "folio_item" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "folio_item" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "folio_item"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE "housekeeping_event" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "housekeeping_event" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "housekeeping_event"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE "pre_checkin" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "pre_checkin" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "pre_checkin"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- Pagamentos já aprovados (ou estornados depois) passam a ter a data em que valeram.
UPDATE "payment" SET "approved_at" = "created_at" WHERE "status" IN ('APPROVED', 'REFUNDED');

-- A função SECURITY DEFINER roda como dono, que precisa enxergar os pré-check-ins sem
-- contexto de hotel (mesmo padrão de `ical_export_token`). Só o dono, nunca phzm_app.
CREATE POLICY owner_precheckin_lookup ON "pre_checkin" FOR SELECT TO CURRENT_USER USING (true);

-- Rota pública /pre-checkin/<token>: hash do token -> hotel, reserva e prazos. Devolve só isso.
CREATE OR REPLACE FUNCTION public.precheckin_lookup(p_hash text)
RETURNS TABLE (tenant_id uuid, reservation_id uuid, expires_at timestamptz, submitted_at timestamptz)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT p.tenant_id, p.reservation_id, p.expires_at, p.submitted_at
    FROM public.pre_checkin p WHERE p.token_hash = p_hash
$$;

REVOKE ALL ON FUNCTION public.precheckin_lookup(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.precheckin_lookup(text) TO phzm_app;
