-- CreateEnum
CREATE TYPE "housekeeping_status" AS ENUM ('CLEAN', 'DIRTY', 'CLEANING', 'MAINTENANCE');

-- CreateTable
CREATE TABLE "room_type" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "photos" TEXT[],
    "base_occupancy" INTEGER NOT NULL,
    "max_occupancy" INTEGER NOT NULL,
    "base_price" INTEGER NOT NULL,
    "extra_adult_price" INTEGER NOT NULL DEFAULT 0,
    "extra_child_price" INTEGER NOT NULL DEFAULT 0,
    "child_max_age" INTEGER NOT NULL DEFAULT 12,
    "guest_picks_unit" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "room_type_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "room" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "room_type_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "floor" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "housekeeping_status" "housekeeping_status" NOT NULL DEFAULT 'CLEAN',
    "sort_order" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "room_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "room_type_tenant_id_name_key" ON "room_type"("tenant_id", "name");

-- CreateIndex
CREATE UNIQUE INDEX "room_type_tenant_id_id_key" ON "room_type"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "room_room_type_id_idx" ON "room"("room_type_id");

-- CreateIndex
CREATE UNIQUE INDEX "room_tenant_id_name_key" ON "room"("tenant_id", "name");

-- AddForeignKey
ALTER TABLE "room_type" ADD CONSTRAINT "room_type_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "room" ADD CONSTRAINT "room_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "room" ADD CONSTRAINT "room_tenant_id_room_type_id_fkey" FOREIGN KEY ("tenant_id", "room_type_id") REFERENCES "room_type"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Manual: CHECKs de domínio e RLS forçado por tenant (padrão de 20261201150000_rls).
-- ---------------------------------------------------------------------------

ALTER TABLE "room_type" ADD CONSTRAINT "room_type_base_occupancy_check" CHECK ("base_occupancy" >= 1);
ALTER TABLE "room_type" ADD CONSTRAINT "room_type_max_occupancy_check" CHECK ("max_occupancy" >= "base_occupancy");
ALTER TABLE "room_type" ADD CONSTRAINT "room_type_prices_check" CHECK (
  "base_price" >= 0 AND "extra_adult_price" >= 0 AND "extra_child_price" >= 0
);

ALTER TABLE "room_type" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "room_type" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "room_type"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE "room" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "room" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "room"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
