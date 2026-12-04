-- Reservas, estadias, bloqueios, ocupação e pagamentos.
--
-- Drift (conferido com Prisma 7.10.1): a extensão btree_gist, a EXCLUDE `no_overlap` e os
-- CHECKs do fim deste arquivo existem só em SQL manual. `prisma migrate diff
-- --from-migrations ... --to-schema ...` (o `pnpm db:drift`) não os reporta: o Prisma não
-- modela exclusion constraints nem CHECKs e ignora extensões sem o preview
-- `postgresqlExtensions`. Nenhum mecanismo de ignore foi necessário.

-- CreateEnum
CREATE TYPE "reservation_channel" AS ENUM ('DIRECT', 'DESK', 'WHATSAPP', 'BOOKING', 'AIRBNB', 'OTHER');

-- CreateEnum
CREATE TYPE "reservation_status" AS ENUM ('PENDING', 'CONFIRMED', 'CHECKED_IN', 'CHECKED_OUT', 'CANCELLED', 'NO_SHOW', 'EXPIRED');

-- CreateEnum
CREATE TYPE "block_kind" AS ENUM ('MAINTENANCE', 'EXTERNAL');

-- CreateEnum
CREATE TYPE "occupancy_kind" AS ENUM ('STAY', 'BLOCK');

-- CreateEnum
CREATE TYPE "payment_kind" AS ENUM ('DEPOSIT', 'BALANCE', 'EXTRA', 'REFUND');

-- CreateEnum
CREATE TYPE "payment_method" AS ENUM ('PIX_MP', 'PIX_MANUAL', 'CASH', 'CARD_DESK', 'TRANSFER');

-- CreateEnum
CREATE TYPE "payment_status" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'EXPIRED', 'REFUNDED');

-- CreateTable
CREATE TABLE "guest" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "phone" TEXT,
    "email" TEXT,
    "notes" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "guest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "reservation" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "guest_id" UUID NOT NULL,
    "channel" "reservation_channel" NOT NULL,
    "status" "reservation_status" NOT NULL,
    "total" INTEGER NOT NULL,
    "policy_snapshot" JSONB NOT NULL,
    "hold_expires_at" TIMESTAMPTZ(3),
    "notes" TEXT,
    "created_by_user_id" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cancelled_at" TIMESTAMPTZ(3),

    CONSTRAINT "reservation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "stay" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "reservation_id" UUID NOT NULL,
    "room_id" UUID NOT NULL,
    "rate_plan_id" UUID NOT NULL,
    "check_in" DATE NOT NULL,
    "check_out" DATE NOT NULL,
    "adults" INTEGER NOT NULL,
    "children" INTEGER NOT NULL DEFAULT 0,
    "price_breakdown" JSONB NOT NULL,
    "total" INTEGER NOT NULL,

    CONSTRAINT "stay_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "block" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "room_id" UUID NOT NULL,
    "kind" "block_kind" NOT NULL,
    "start_date" DATE NOT NULL,
    "end_date" DATE NOT NULL,
    "reason" TEXT,
    "external_uid" TEXT,
    "created_by_user_id" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "block_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "room_occupancy" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "room_id" UUID NOT NULL,
    "start_date" DATE NOT NULL,
    "end_date" DATE NOT NULL,
    "kind" "occupancy_kind" NOT NULL,
    "stay_id" UUID,
    "block_id" UUID,
    "active" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "room_occupancy_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payment" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "reservation_id" UUID NOT NULL,
    "kind" "payment_kind" NOT NULL,
    "method" "payment_method" NOT NULL,
    "amount" INTEGER NOT NULL,
    "status" "payment_status" NOT NULL,
    "provider_payment_id" TEXT,
    "expires_at" TIMESTAMPTZ(3),
    "confirmed_by_user_id" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "guest_tenant_id_id_key" ON "guest"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "reservation_tenant_id_guest_id_idx" ON "reservation"("tenant_id", "guest_id");

-- CreateIndex
CREATE UNIQUE INDEX "reservation_tenant_id_code_key" ON "reservation"("tenant_id", "code");

-- CreateIndex
CREATE UNIQUE INDEX "reservation_tenant_id_id_key" ON "reservation"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "stay_tenant_id_reservation_id_idx" ON "stay"("tenant_id", "reservation_id");

-- CreateIndex
CREATE INDEX "stay_tenant_id_room_id_idx" ON "stay"("tenant_id", "room_id");

-- CreateIndex
CREATE INDEX "stay_tenant_id_rate_plan_id_idx" ON "stay"("tenant_id", "rate_plan_id");

-- CreateIndex
CREATE UNIQUE INDEX "stay_tenant_id_id_key" ON "stay"("tenant_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "stay_tenant_id_id_room_id_check_in_check_out_key" ON "stay"("tenant_id", "id", "room_id", "check_in", "check_out");

-- CreateIndex
CREATE INDEX "block_tenant_id_room_id_idx" ON "block"("tenant_id", "room_id");

-- CreateIndex
CREATE UNIQUE INDEX "block_tenant_id_id_key" ON "block"("tenant_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "block_tenant_id_id_room_id_start_date_end_date_key" ON "block"("tenant_id", "id", "room_id", "start_date", "end_date");

-- CreateIndex
CREATE INDEX "room_occupancy_tenant_id_room_id_idx" ON "room_occupancy"("tenant_id", "room_id");

-- CreateIndex
CREATE UNIQUE INDEX "room_occupancy_tenant_id_stay_id_key" ON "room_occupancy"("tenant_id", "stay_id");

-- CreateIndex
CREATE UNIQUE INDEX "room_occupancy_tenant_id_block_id_key" ON "room_occupancy"("tenant_id", "block_id");

-- CreateIndex
CREATE UNIQUE INDEX "payment_tenant_id_provider_payment_id_key" ON "payment"("tenant_id", "provider_payment_id");

-- CreateIndex
CREATE INDEX "payment_tenant_id_reservation_id_idx" ON "payment"("tenant_id", "reservation_id");

-- CreateIndex
CREATE UNIQUE INDEX "room_tenant_id_id_key" ON "room"("tenant_id", "id");

-- AddForeignKey
ALTER TABLE "guest" ADD CONSTRAINT "guest_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reservation" ADD CONSTRAINT "reservation_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reservation" ADD CONSTRAINT "reservation_tenant_id_guest_id_fkey" FOREIGN KEY ("tenant_id", "guest_id") REFERENCES "guest"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stay" ADD CONSTRAINT "stay_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stay" ADD CONSTRAINT "stay_tenant_id_reservation_id_fkey" FOREIGN KEY ("tenant_id", "reservation_id") REFERENCES "reservation"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stay" ADD CONSTRAINT "stay_tenant_id_room_id_fkey" FOREIGN KEY ("tenant_id", "room_id") REFERENCES "room"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stay" ADD CONSTRAINT "stay_tenant_id_rate_plan_id_fkey" FOREIGN KEY ("tenant_id", "rate_plan_id") REFERENCES "rate_plan"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "block" ADD CONSTRAINT "block_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "block" ADD CONSTRAINT "block_tenant_id_room_id_fkey" FOREIGN KEY ("tenant_id", "room_id") REFERENCES "room"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "room_occupancy" ADD CONSTRAINT "room_occupancy_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "room_occupancy" ADD CONSTRAINT "room_occupancy_tenant_id_room_id_fkey" FOREIGN KEY ("tenant_id", "room_id") REFERENCES "room"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "room_occupancy" ADD CONSTRAINT "room_occupancy_tenant_id_stay_id_room_id_start_date_end_da_fkey" FOREIGN KEY ("tenant_id", "stay_id", "room_id", "start_date", "end_date") REFERENCES "stay"("tenant_id", "id", "room_id", "check_in", "check_out") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "room_occupancy" ADD CONSTRAINT "room_occupancy_tenant_id_block_id_room_id_start_date_end_d_fkey" FOREIGN KEY ("tenant_id", "block_id", "room_id", "start_date", "end_date") REFERENCES "block"("tenant_id", "id", "room_id", "start_date", "end_date") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment" ADD CONSTRAINT "payment_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment" ADD CONSTRAINT "payment_tenant_id_reservation_id_fkey" FOREIGN KEY ("tenant_id", "reservation_id") REFERENCES "reservation"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Manual: CHECKs de domínio, a EXCLUDE anti-overbooking e RLS forçado por tenant
-- (padrão de 20261201150000_rls). Valores em centavos.
-- ---------------------------------------------------------------------------

ALTER TABLE "reservation" ADD CONSTRAINT "reservation_total_check" CHECK ("total" >= 0);

ALTER TABLE "stay" ADD CONSTRAINT "stay_dates_check" CHECK ("check_out" > "check_in");
ALTER TABLE "stay" ADD CONSTRAINT "stay_total_check" CHECK ("total" >= 0);
ALTER TABLE "stay" ADD CONSTRAINT "stay_adults_check" CHECK ("adults" >= 1);
ALTER TABLE "stay" ADD CONSTRAINT "stay_children_check" CHECK ("children" >= 0);

ALTER TABLE "block" ADD CONSTRAINT "block_dates_check" CHECK ("end_date" > "start_date");

-- Estorno é kind = REFUND com valor positivo; o sinal entra no cálculo do saldo.
ALTER TABLE "payment" ADD CONSTRAINT "payment_amount_check" CHECK ("amount" > 0);

-- Trava anti-overbooking: duas ocupações ativas do mesmo quarto não podem ter noites em
-- comum. Intervalo [start, end): o dia do check-out de uma pode ser o check-in da outra.
-- btree_gist permite combinar igualdade de uuid (=) com sobreposição de range (&&) na GiST.
-- tenant_id entra na chave para a EXCLUDE nunca comparar linhas de hotéis diferentes:
-- sem ele, um insert com o room_id de outro hotel daria 23P01 ou 23503 conforme as
-- reservas alheias (oráculo). Com ele, a FK de quarto sempre decide (23503).
--
-- Quarto e datas da ocupação são cópia dos da estadia/bloqueio, garantida pela FK de 5
-- colunas com ON UPDATE CASCADE (gerada acima): alterar a estadia propaga para a
-- ocupação, e a EXCLUDE é reavaliada na propagação. Alterar a ocupação direto falha (23503).
CREATE EXTENSION IF NOT EXISTS btree_gist;

ALTER TABLE "room_occupancy" ADD CONSTRAINT occupancy_dates CHECK (end_date > start_date);
ALTER TABLE "room_occupancy" ADD CONSTRAINT occupancy_one_owner
  CHECK ((kind = 'STAY' AND stay_id IS NOT NULL AND block_id IS NULL)
      OR (kind = 'BLOCK' AND block_id IS NOT NULL AND stay_id IS NULL));
ALTER TABLE "room_occupancy" ADD CONSTRAINT no_overlap
  EXCLUDE USING gist (tenant_id WITH =, room_id WITH =, daterange(start_date, end_date, '[)') WITH &&) WHERE (active);

ALTER TABLE "guest" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "guest" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "guest"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE "reservation" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "reservation" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "reservation"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE "stay" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "stay" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "stay"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE "block" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "block" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "block"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE "room_occupancy" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "room_occupancy" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "room_occupancy"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE "payment" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "payment" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "payment"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

