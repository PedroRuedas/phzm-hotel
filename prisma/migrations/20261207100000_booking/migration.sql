-- CreateEnum
CREATE TYPE "refund_request_status" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- AlterTable
ALTER TABLE "guest" ADD COLUMN     "consent_at" TIMESTAMPTZ(3),
ADD COLUMN     "consent_version" TEXT;

-- AlterTable
ALTER TABLE "reservation" ADD COLUMN     "consent_at" TIMESTAMPTZ(3),
ADD COLUMN     "consent_version" TEXT,
ADD COLUMN     "deposit_amount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "public_token" TEXT;

-- CreateTable
CREATE TABLE "refund_request" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "reservation_id" UUID NOT NULL,
    "amount" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "status" "refund_request_status" NOT NULL DEFAULT 'PENDING',
    "requested_by_user_id" TEXT NOT NULL,
    "decided_by_user_id" TEXT,
    "decided_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "refund_request_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "refund_request_tenant_id_reservation_id_idx" ON "refund_request"("tenant_id", "reservation_id");

-- CreateIndex
CREATE UNIQUE INDEX "reservation_public_token_key" ON "reservation"("public_token");

-- AddForeignKey
ALTER TABLE "refund_request" ADD CONSTRAINT "refund_request_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "refund_request" ADD CONSTRAINT "refund_request_tenant_id_reservation_id_fkey" FOREIGN KEY ("tenant_id", "reservation_id") REFERENCES "reservation"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Manual: CHECKs, índice parcial e RLS forçado (padrão de 20261203090000_reservations).
-- O Prisma não modela CHECKs nem índices parciais; `db:drift` não os reporta.
-- ---------------------------------------------------------------------------

ALTER TABLE "reservation" ADD CONSTRAINT "reservation_total_deposit_check" CHECK (
  "deposit_amount" >= 0 AND "deposit_amount" <= "total"
);
ALTER TABLE "refund_request" ADD CONSTRAINT "refund_request_amount_check" CHECK ("amount" > 0);

-- No máximo um pedido PENDING por reserva.
CREATE UNIQUE INDEX "refund_request_one_pending_key" ON "refund_request"("tenant_id", "reservation_id")
  WHERE "status" = 'PENDING';

ALTER TABLE "refund_request" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "refund_request" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "refund_request"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
