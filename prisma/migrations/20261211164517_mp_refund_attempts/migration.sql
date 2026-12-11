/*
  Warnings:

  - A unique constraint covering the columns `[tenant_id,retry_of_refund_id]` on the table `payment` will be added. If there are existing duplicate values, this will fail.

*/
-- AlterTable
ALTER TABLE "payment" ADD COLUMN     "last_error" TEXT,
ADD COLUMN     "refund_submitted_at" TIMESTAMPTZ(3),
ADD COLUMN     "retry_of_refund_id" UUID;

-- CreateIndex
CREATE INDEX "payment_tenant_id_refund_of_payment_id_idx" ON "payment"("tenant_id", "refund_of_payment_id");

-- CreateIndex
CREATE UNIQUE INDEX "payment_tenant_id_retry_of_refund_id_key" ON "payment"("tenant_id", "retry_of_refund_id");

-- AddForeignKey
ALTER TABLE "payment" ADD CONSTRAINT "payment_tenant_id_retry_of_refund_id_fkey" FOREIGN KEY ("tenant_id", "retry_of_refund_id") REFERENCES "payment"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
