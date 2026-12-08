-- CreateEnum
CREATE TYPE "deposit_type" AS ENUM ('PCT', 'FIXED', 'FULL');

-- CreateEnum
CREATE TYPE "pix_key_type" AS ENUM ('CPF', 'CNPJ', 'EMAIL', 'PHONE', 'RANDOM');

-- CreateTable
CREATE TABLE "tenant_settings" (
    "tenant_id" UUID NOT NULL,
    "deposit_type" "deposit_type" NOT NULL DEFAULT 'PCT',
    "deposit_value" INTEGER NOT NULL DEFAULT 30,
    "site_hold_minutes" INTEGER NOT NULL DEFAULT 30,
    "desk_hold_hours" INTEGER NOT NULL DEFAULT 24,
    "no_show_cutoff_time" TEXT NOT NULL DEFAULT '18:00',
    "pix_key" TEXT,
    "pix_key_type" "pix_key_type",
    "pix_holder_name" TEXT,
    "whatsapp_contact" TEXT,
    "address_line" TEXT,
    "public_description" TEXT,
    "public_booking_enabled" BOOLEAN NOT NULL DEFAULT false,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "tenant_settings_pkey" PRIMARY KEY ("tenant_id")
);

-- AddForeignKey
ALTER TABLE "tenant_settings" ADD CONSTRAINT "tenant_settings_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Manual: CHECKs de domínio e RLS forçado por tenant (padrão de 20261202110000_rates).
-- ---------------------------------------------------------------------------

-- PCT é percentual (0..100); FIXED é em centavos; FULL ignora o valor.
ALTER TABLE "tenant_settings" ADD CONSTRAINT "tenant_settings_deposit_value_check" CHECK (
  "deposit_value" >= 0
  AND ("deposit_type" <> 'PCT' OR "deposit_value" <= 100)
);
ALTER TABLE "tenant_settings" ADD CONSTRAINT "tenant_settings_site_hold_minutes_check" CHECK (
  "site_hold_minutes" BETWEEN 10 AND 120
);
ALTER TABLE "tenant_settings" ADD CONSTRAINT "tenant_settings_desk_hold_hours_check" CHECK (
  "desk_hold_hours" BETWEEN 1 AND 168
);
ALTER TABLE "tenant_settings" ADD CONSTRAINT "tenant_settings_no_show_cutoff_time_check" CHECK (
  "no_show_cutoff_time" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
);
ALTER TABLE "tenant_settings" ADD CONSTRAINT "tenant_settings_whatsapp_contact_check" CHECK (
  "whatsapp_contact" IS NULL OR "whatsapp_contact" ~ '^\+[1-9][0-9]{7,14}$'
);

ALTER TABLE "tenant_settings" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "tenant_settings" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "tenant_settings"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
