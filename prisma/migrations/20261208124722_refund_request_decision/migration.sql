-- AlterTable
ALTER TABLE "refund_request" ADD COLUMN     "by_hotel" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "decision_reason" TEXT,
ADD COLUMN     "pct" INTEGER;

-- Percentual da política: 0..100 (nulo nos pedidos anteriores a esta coluna).
ALTER TABLE "refund_request" ADD CONSTRAINT "refund_request_pct_check" CHECK ("pct" IS NULL OR ("pct" >= 0 AND "pct" <= 100));
