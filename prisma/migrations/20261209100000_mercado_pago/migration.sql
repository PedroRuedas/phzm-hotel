-- CreateEnum
CREATE TYPE "mp_connection_status" AS ENUM ('CONNECTED', 'NEEDS_RECONNECT', 'DISCONNECTED');

-- AlterTable
ALTER TABLE "guest" ADD COLUMN     "cpf_enc" TEXT;

-- AlterTable
ALTER TABLE "payment" ADD COLUMN     "last_synced_at" TIMESTAMPTZ(3),
ADD COLUMN     "orphan" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "provider_account_id" TEXT,
ADD COLUMN     "provider_refund_id" TEXT,
ADD COLUMN     "provider_status" TEXT,
ADD COLUMN     "qr_code" TEXT,
ADD COLUMN     "qr_code_base64" TEXT,
ADD COLUMN     "refund_of_payment_id" UUID;

-- CreateTable
CREATE TABLE "mp_connection" (
    "tenant_id" UUID NOT NULL,
    "mp_user_id" TEXT NOT NULL,
    "nickname" TEXT,
    "public_key" TEXT,
    "live_mode" BOOLEAN NOT NULL,
    "access_token_enc" TEXT NOT NULL,
    "refresh_token_enc" TEXT,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "status" "mp_connection_status" NOT NULL,
    "connected_by_user_id" TEXT NOT NULL,
    "connected_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_error" TEXT,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "mp_connection_pkey" PRIMARY KEY ("tenant_id")
);

-- CreateTable
CREATE TABLE "oauth_state" (
    "state" TEXT NOT NULL,
    "tenant_id" UUID NOT NULL,
    "user_id" TEXT NOT NULL,
    "code_verifier" TEXT NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "used_at" TIMESTAMPTZ(3),

    CONSTRAINT "oauth_state_pkey" PRIMARY KEY ("state")
);

-- CreateTable
CREATE TABLE "webhook_event" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'mercadopago',
    "request_id" TEXT NOT NULL,
    "data_id" TEXT NOT NULL,
    "topic" TEXT NOT NULL,
    "received_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processed_at" TIMESTAMPTZ(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "last_error" TEXT,

    CONSTRAINT "webhook_event_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "webhook_event_tenant_id_provider_request_id_data_id_key" ON "webhook_event"("tenant_id", "provider", "request_id", "data_id");

-- CreateIndex
CREATE UNIQUE INDEX "payment_tenant_id_id_key" ON "payment"("tenant_id", "id");

-- AddForeignKey
ALTER TABLE "payment" ADD CONSTRAINT "payment_tenant_id_refund_of_payment_id_fkey" FOREIGN KEY ("tenant_id", "refund_of_payment_id") REFERENCES "payment"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mp_connection" ADD CONSTRAINT "mp_connection_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "oauth_state" ADD CONSTRAINT "oauth_state_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "webhook_event" ADD CONSTRAINT "webhook_event_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------
-- Manual: índice parcial, RLS forçado e consume_oauth_state (padrão de
-- 20261207100000_booking e 20261201150000_rls). O Prisma não modela índice
-- parcial nem policies; `db:drift` não os reporta.
-- ---------------------------------------------------------------------------

-- Varredura do worker: pagamentos Pix do Mercado Pago por status.
CREATE INDEX "payment_pix_mp_status_idx" ON "payment"("tenant_id", "status")
  WHERE "method" = 'PIX_MP';

ALTER TABLE "mp_connection" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "mp_connection" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "mp_connection"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE "webhook_event" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "webhook_event" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "webhook_event"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE "oauth_state" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "oauth_state" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "oauth_state"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- FORCE vale para o dono, e o dono não é superuser em produção. A função SECURITY
-- DEFINER abaixo roda como dono, então ele precisa ler e marcar `oauth_state`.
-- A policy vale só para o papel dono (o da migration), nunca para phzm_app.
CREATE POLICY owner_consume_state ON "oauth_state" FOR SELECT TO CURRENT_USER USING (true);
CREATE POLICY owner_consume_state_update ON "oauth_state" FOR UPDATE TO CURRENT_USER
  USING (true) WITH CHECK (true);

-- O callback do OAuth chega sem sessão nem hotel: este é o único caminho de leitura do
-- `state`. Uso único (marca used_at) e recusa linha expirada, numa só instrução atômica.
CREATE OR REPLACE FUNCTION public.consume_oauth_state(p_state text)
RETURNS TABLE (tenant_id uuid, user_id text, code_verifier text)
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  UPDATE public.oauth_state AS s
     SET used_at = now()
   WHERE s.state = p_state
     AND s.used_at IS NULL
     AND s.expires_at > now()
  RETURNING s.tenant_id, s.user_id, s.code_verifier
$$;

REVOKE ALL ON FUNCTION public.consume_oauth_state(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.consume_oauth_state(text) TO phzm_app;
