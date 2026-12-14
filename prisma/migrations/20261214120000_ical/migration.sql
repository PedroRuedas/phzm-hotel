-- CreateEnum
CREATE TYPE "ical_channel" AS ENUM ('BOOKING', 'AIRBNB', 'OTHER');

-- CreateEnum
CREATE TYPE "sync_conflict_status" AS ENUM ('OPEN', 'RESOLVED');

-- AlterTable
ALTER TABLE "block" ADD COLUMN     "ical_feed_id" UUID;

-- CreateTable
CREATE TABLE "ical_feed" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "room_id" UUID NOT NULL,
    "channel" "ical_channel" NOT NULL,
    "url_enc" TEXT NOT NULL,
    "url_host" TEXT NOT NULL,
    "url_hash" TEXT NOT NULL,
    "last_sync_at" TIMESTAMPTZ(3),
    "last_success_at" TIMESTAMPTZ(3),
    "last_error" TEXT,
    "created_by_user_id" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ical_feed_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ical_export_token" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "room_id" UUID NOT NULL,
    "channel" "ical_channel" NOT NULL,
    "token_enc" TEXT NOT NULL,
    "token_hash" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ical_export_token_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sync_conflict" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "ical_feed_id" UUID NOT NULL,
    "external_uid" TEXT NOT NULL,
    "start_date" DATE NOT NULL,
    "end_date" DATE NOT NULL,
    "conflicting_stay_id" UUID,
    "status" "sync_conflict_status" NOT NULL DEFAULT 'OPEN',
    "resolution" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved_at" TIMESTAMPTZ(3),

    CONSTRAINT "sync_conflict_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ical_feed_tenant_id_id_key" ON "ical_feed"("tenant_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "ical_feed_tenant_id_room_id_url_hash_key" ON "ical_feed"("tenant_id", "room_id", "url_hash");

-- CreateIndex
CREATE UNIQUE INDEX "ical_export_token_token_hash_key" ON "ical_export_token"("token_hash");

-- CreateIndex
CREATE UNIQUE INDEX "ical_export_token_tenant_id_room_id_channel_key" ON "ical_export_token"("tenant_id", "room_id", "channel");

-- CreateIndex
CREATE INDEX "sync_conflict_tenant_id_ical_feed_id_idx" ON "sync_conflict"("tenant_id", "ical_feed_id");

-- CreateIndex
CREATE UNIQUE INDEX "block_tenant_id_ical_feed_id_external_uid_key" ON "block"("tenant_id", "ical_feed_id", "external_uid");

-- AddForeignKey
ALTER TABLE "block" ADD CONSTRAINT "block_tenant_id_ical_feed_id_fkey" FOREIGN KEY ("tenant_id", "ical_feed_id") REFERENCES "ical_feed"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ical_feed" ADD CONSTRAINT "ical_feed_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ical_feed" ADD CONSTRAINT "ical_feed_tenant_id_room_id_fkey" FOREIGN KEY ("tenant_id", "room_id") REFERENCES "room"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ical_export_token" ADD CONSTRAINT "ical_export_token_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ical_export_token" ADD CONSTRAINT "ical_export_token_tenant_id_room_id_fkey" FOREIGN KEY ("tenant_id", "room_id") REFERENCES "room"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sync_conflict" ADD CONSTRAINT "sync_conflict_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sync_conflict" ADD CONSTRAINT "sync_conflict_tenant_id_ical_feed_id_fkey" FOREIGN KEY ("tenant_id", "ical_feed_id") REFERENCES "ical_feed"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Fase 4: isolamento por hotel (RLS ENABLE + FORCE), como nas tabelas da 3B.
-- ---------------------------------------------------------------------------
ALTER TABLE "ical_feed" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ical_feed" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ical_feed"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE "ical_export_token" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ical_export_token" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ical_export_token"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE "sync_conflict" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "sync_conflict" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "sync_conflict"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- No máximo um conflito aberto por evento de um calendário (a sincronização repetida não
-- duplica o alerta). Os resolvidos ficam como histórico.
CREATE UNIQUE INDEX "sync_conflict_open_uniq" ON "sync_conflict"("tenant_id", "ical_feed_id", "external_uid")
  WHERE "status" = 'OPEN';

-- A função SECURITY DEFINER roda como dono, que precisa enxergar os tokens sem contexto
-- de hotel (mesmo padrão de `tenant`, na migration de RLS). Só o dono, nunca phzm_app.
CREATE POLICY owner_export_lookup ON "ical_export_token" FOR SELECT TO CURRENT_USER USING (true);

-- Rota pública /ical/<token>.ics: hash do token -> hotel, quarto e canal. Devolve só isso.
CREATE OR REPLACE FUNCTION public.ical_export_lookup(p_hash text)
RETURNS TABLE (tenant_id uuid, room_id uuid, channel ical_channel)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT t.tenant_id, t.room_id, t.channel FROM public.ical_export_token t WHERE t.token_hash = p_hash
$$;

REVOKE ALL ON FUNCTION public.ical_export_lookup(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.ical_export_lookup(text) TO phzm_app;
