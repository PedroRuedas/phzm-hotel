-- Fase 5B: acompanhantes, documentos, dados sensíveis, FNRH e mensagens.
--
-- O dono (papel da migration) não é superuser em produção: toda leitura ou escrita de dados em
-- tabela com FORCE RLS abaixo vem entre `NO FORCE` e `FORCE` (mesma transação da migration, então
-- o app nunca vê a tabela sem FORCE). As tabelas novas recebem RLS só depois do backfill.
--
-- Drift: o índice único parcial de `reservation_guest`, as policies, as funções e o
-- `SET NULL ("pre_checkin_id")` da FK de `guest_document` existem só aqui. O Prisma não modela
-- índices parciais nem policies; `db:drift` não os reporta.

-- CreateEnum
CREATE TYPE "guest_document_kind" AS ENUM ('FRONT', 'BACK', 'PASSPORT', 'OTHER');

-- CreateEnum
CREATE TYPE "document_delete_reason" AS ENUM ('MANUAL', 'RETENTION', 'ANONYMIZED', 'ORPHAN');

-- CreateEnum
CREATE TYPE "sensitive_source" AS ENUM ('PRECHECKIN', 'DESK');

-- CreateEnum
CREATE TYPE "sensitive_consent_by" AS ENUM ('SELF', 'GUARDIAN', 'DESK');

-- CreateEnum
CREATE TYPE "fnrh_connection_status" AS ENUM ('CONNECTED', 'NEEDS_RECONNECT');

-- CreateEnum
CREATE TYPE "fnrh_operation" AS ENUM ('REGISTER', 'ADD_GUEST', 'CHECKOUT');

-- CreateEnum
CREATE TYPE "fnrh_submission_status" AS ENUM ('PENDING', 'PROCESSING', 'SENT', 'FAILED', 'BLOCKED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "message_channel" AS ENUM ('WHATSAPP', 'EMAIL');

-- CreateEnum
CREATE TYPE "message_status" AS ENUM ('QUEUED', 'SENDING', 'SENT', 'DELIVERED', 'READ', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "whatsapp_opt_in_source" AS ENUM ('CHECKOUT', 'DESK', 'PRECHECKIN');

-- CreateEnum
CREATE TYPE "precheckin_documents_mode" AS ENUM ('OFF', 'OPTIONAL', 'REQUIRED');

-- AlterTable
ALTER TABLE "guest" ADD COLUMN     "cpf_lookup" TEXT,
ADD COLUMN     "passport_lookup" TEXT,
ADD COLUMN     "phone_lookup" TEXT,
ADD COLUMN     "whatsapp_opt_in_at" TIMESTAMPTZ(3),
ADD COLUMN     "whatsapp_opt_in_source" "whatsapp_opt_in_source",
ADD COLUMN     "whatsapp_opt_in_version" TEXT,
ADD COLUMN     "whatsapp_opt_out_at" TIMESTAMPTZ(3);

-- AlterTable
ALTER TABLE "pre_checkin" ADD COLUMN     "documents_consent_version" TEXT,
ADD COLUMN     "issued_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN     "sensitive_consent_version" TEXT,
ADD COLUMN     "whatsapp_opt_in" BOOLEAN;

-- AlterTable
ALTER TABLE "reservation" ADD COLUMN     "checked_in_at" TIMESTAMPTZ(3),
ADD COLUMN     "checked_out_at" TIMESTAMPTZ(3),
ADD COLUMN     "fnrh_reserva_id" TEXT;

-- AlterTable
ALTER TABLE "tenant" ADD COLUMN     "cadastur" TEXT,
ADD COLUMN     "cnpj" TEXT;

-- AlterTable
ALTER TABLE "tenant_settings" ADD COLUMN     "arrival_instructions" TEXT,
ADD COLUMN     "auto_anonymize_years" INTEGER,
ADD COLUMN     "document_retention_days" INTEGER NOT NULL DEFAULT 90,
ADD COLUMN     "precheckin_documents" "precheckin_documents_mode" NOT NULL DEFAULT 'OPTIONAL',
ADD COLUMN     "reminder_days_before" INTEGER NOT NULL DEFAULT 2,
ADD COLUMN     "reminder_enabled" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "review_enabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "review_url" TEXT;

-- CreateTable
CREATE TABLE "reservation_guest" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "reservation_id" UUID NOT NULL,
    "guest_id" UUID NOT NULL,
    "is_primary" BOOLEAN NOT NULL DEFAULT false,
    "guardian_guest_id" UUID,
    "position" INTEGER NOT NULL DEFAULT 0,
    "fnrh_hospede_id" TEXT,
    "fnrh_excluded_at" TIMESTAMPTZ(3),
    "fnrh_excluded_reason" TEXT,
    "fnrh_checked_out_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "reservation_guest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "guest_document" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "guest_id" UUID,
    "reservation_id" UUID NOT NULL,
    "pre_checkin_id" UUID,
    "slot" INTEGER,
    "upload_token_prefix" TEXT,
    "kind" "guest_document_kind" NOT NULL,
    "storage_key" TEXT,
    "mime" TEXT NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "sha256" TEXT,
    "consent_version" TEXT NOT NULL,
    "uploaded_by_user_id" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ(3),
    "delete_reason" "document_delete_reason",
    "purged_at" TIMESTAMPTZ(3),

    CONSTRAINT "guest_document_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "guest_sensitive" (
    "guest_id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "race_enc" TEXT,
    "disability_enc" TEXT,
    "disability_type_enc" TEXT,
    "consent_version" TEXT NOT NULL,
    "consent_at" TIMESTAMPTZ(3) NOT NULL,
    "source" "sensitive_source" NOT NULL,
    "consented_by" "sensitive_consent_by" NOT NULL,
    "guardian_guest_id" UUID,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "guest_sensitive_pkey" PRIMARY KEY ("tenant_id","guest_id")
);

-- CreateTable
CREATE TABLE "fnrh_connection" (
    "tenant_id" UUID NOT NULL,
    "user_enc" TEXT NOT NULL,
    "key_enc" TEXT NOT NULL,
    "requester_cpf_enc" TEXT NOT NULL,
    "requester_cpf_last4" TEXT NOT NULL,
    "status" "fnrh_connection_status" NOT NULL,
    "auto_submit" BOOLEAN NOT NULL DEFAULT true,
    "last_error" TEXT,
    "last_checked_at" TIMESTAMPTZ(3),
    "connected_by_user_id" TEXT NOT NULL,
    "connected_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "last_import_at" TIMESTAMPTZ(3),
    "last_import_imported" INTEGER NOT NULL DEFAULT 0,
    "last_import_unmatched" INTEGER NOT NULL DEFAULT 0,
    "last_import_ambiguous" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "fnrh_connection_pkey" PRIMARY KEY ("tenant_id")
);

-- CreateTable
CREATE TABLE "fnrh_submission" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "reservation_id" UUID NOT NULL,
    "guest_id" UUID,
    "operation" "fnrh_operation" NOT NULL,
    "status" "fnrh_submission_status" NOT NULL DEFAULT 'PENDING',
    "idempotency_key" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_error" TEXT,
    "fnrh_id" TEXT,
    "sent_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "fnrh_submission_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "message_log" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "reservation_id" UUID,
    "guest_id" UUID,
    "channel" "message_channel" NOT NULL,
    "template" TEXT NOT NULL,
    "status" "message_status" NOT NULL DEFAULT 'QUEUED',
    "idempotency_key" TEXT NOT NULL,
    "params_enc" TEXT,
    "to_lookup" TEXT,
    "to_last4" TEXT,
    "sender_id" TEXT,
    "provider_message_id" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "stale_at" TIMESTAMPTZ(3),
    "last_error" TEXT,
    "meta_code" TEXT,
    "pricing_category" TEXT,
    "queued_by_user_id" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sent_at" TIMESTAMPTZ(3),
    "delivered_at" TIMESTAMPTZ(3),
    "read_at" TIMESTAMPTZ(3),
    "failed_at" TIMESTAMPTZ(3),

    CONSTRAINT "message_log_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fnrh_domain" (
    "domain" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "fetched_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "fnrh_domain_pkey" PRIMARY KEY ("domain","code")
);

-- CreateTable
CREATE TABLE "whatsapp_suppression" (
    "to_lookup" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "whatsapp_suppression_pkey" PRIMARY KEY ("to_lookup")
);

-- CreateIndex
CREATE INDEX "reservation_guest_tenant_id_guest_id_idx" ON "reservation_guest"("tenant_id", "guest_id");

-- CreateIndex
CREATE UNIQUE INDEX "reservation_guest_tenant_id_reservation_id_guest_id_key" ON "reservation_guest"("tenant_id", "reservation_id", "guest_id");

-- CreateIndex
CREATE INDEX "guest_document_tenant_id_guest_id_idx" ON "guest_document"("tenant_id", "guest_id");

-- CreateIndex
CREATE INDEX "guest_document_tenant_id_reservation_id_idx" ON "guest_document"("tenant_id", "reservation_id");

-- CreateIndex
CREATE INDEX "guest_document_tenant_id_pre_checkin_id_idx" ON "guest_document"("tenant_id", "pre_checkin_id");

-- CreateIndex
CREATE INDEX "guest_document_deleted_at_purged_at_idx" ON "guest_document"("deleted_at", "purged_at");

-- CreateIndex
CREATE INDEX "fnrh_submission_status_next_attempt_at_idx" ON "fnrh_submission"("status", "next_attempt_at");

-- CreateIndex
CREATE INDEX "fnrh_submission_tenant_id_reservation_id_idx" ON "fnrh_submission"("tenant_id", "reservation_id");

-- CreateIndex
CREATE UNIQUE INDEX "fnrh_submission_tenant_id_idempotency_key_key" ON "fnrh_submission"("tenant_id", "idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "message_log_provider_message_id_key" ON "message_log"("provider_message_id");

-- CreateIndex
CREATE INDEX "message_log_status_next_attempt_at_idx" ON "message_log"("status", "next_attempt_at");

-- CreateIndex
CREATE INDEX "message_log_tenant_id_reservation_id_idx" ON "message_log"("tenant_id", "reservation_id");

-- CreateIndex
CREATE INDEX "message_log_to_lookup_created_at_idx" ON "message_log"("to_lookup", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "message_log_tenant_id_idempotency_key_key" ON "message_log"("tenant_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "guest_tenant_id_cpf_lookup_idx" ON "guest"("tenant_id", "cpf_lookup");

-- CreateIndex
CREATE INDEX "guest_tenant_id_passport_lookup_idx" ON "guest"("tenant_id", "passport_lookup");

-- CreateIndex
CREATE INDEX "guest_tenant_id_phone_lookup_idx" ON "guest"("tenant_id", "phone_lookup");

-- CreateIndex
CREATE UNIQUE INDEX "pre_checkin_tenant_id_id_key" ON "pre_checkin"("tenant_id", "id");

-- AddForeignKey
ALTER TABLE "reservation_guest" ADD CONSTRAINT "reservation_guest_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reservation_guest" ADD CONSTRAINT "reservation_guest_tenant_id_reservation_id_fkey" FOREIGN KEY ("tenant_id", "reservation_id") REFERENCES "reservation"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reservation_guest" ADD CONSTRAINT "reservation_guest_tenant_id_guest_id_fkey" FOREIGN KEY ("tenant_id", "guest_id") REFERENCES "guest"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reservation_guest" ADD CONSTRAINT "reservation_guest_tenant_id_guardian_guest_id_fkey" FOREIGN KEY ("tenant_id", "guardian_guest_id") REFERENCES "guest"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "guest_document" ADD CONSTRAINT "guest_document_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "guest_document" ADD CONSTRAINT "guest_document_tenant_id_guest_id_fkey" FOREIGN KEY ("tenant_id", "guest_id") REFERENCES "guest"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "guest_document" ADD CONSTRAINT "guest_document_tenant_id_reservation_id_fkey" FOREIGN KEY ("tenant_id", "reservation_id") REFERENCES "reservation"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
-- Editada à mão: `SET NULL ("pre_checkin_id")` (Postgres 15+) anula só o pré-check-in. O
-- `SET NULL` simples que o Prisma gera anularia também `tenant_id` (NOT NULL) e a anonimização,
-- que apaga o `pre_checkin`, falharia com 23502.
ALTER TABLE "guest_document" ADD CONSTRAINT "guest_document_tenant_id_pre_checkin_id_fkey" FOREIGN KEY ("tenant_id", "pre_checkin_id") REFERENCES "pre_checkin"("tenant_id", "id") ON DELETE SET NULL ("pre_checkin_id") ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "guest_sensitive" ADD CONSTRAINT "guest_sensitive_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "guest_sensitive" ADD CONSTRAINT "guest_sensitive_tenant_id_guest_id_fkey" FOREIGN KEY ("tenant_id", "guest_id") REFERENCES "guest"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "guest_sensitive" ADD CONSTRAINT "guest_sensitive_tenant_id_guardian_guest_id_fkey" FOREIGN KEY ("tenant_id", "guardian_guest_id") REFERENCES "guest"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fnrh_connection" ADD CONSTRAINT "fnrh_connection_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fnrh_submission" ADD CONSTRAINT "fnrh_submission_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fnrh_submission" ADD CONSTRAINT "fnrh_submission_tenant_id_reservation_id_fkey" FOREIGN KEY ("tenant_id", "reservation_id") REFERENCES "reservation"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fnrh_submission" ADD CONSTRAINT "fnrh_submission_tenant_id_guest_id_fkey" FOREIGN KEY ("tenant_id", "guest_id") REFERENCES "guest"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "message_log" ADD CONSTRAINT "message_log_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "message_log" ADD CONSTRAINT "message_log_tenant_id_reservation_id_fkey" FOREIGN KEY ("tenant_id", "reservation_id") REFERENCES "reservation"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "message_log" ADD CONSTRAINT "message_log_tenant_id_guest_id_fkey" FOREIGN KEY ("tenant_id", "guest_id") REFERENCES "guest"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------
-- Backfill: uma linha de hóspede principal por reserva, a partir de `reservation.guest_id`.
-- Roda antes de ligar a RLS de `reservation_guest`. `reservation` tem FORCE RLS: sem o NO FORCE,
-- o dono (sem superuser em produção) não enxergaria nenhuma reserva.
-- ---------------------------------------------------------------------------
ALTER TABLE "reservation" NO FORCE ROW LEVEL SECURITY;
-- fase5b:guest-backfill:begin (o teste de schema reexecuta este trecho)
INSERT INTO "reservation_guest" ("id", "tenant_id", "reservation_id", "guest_id", "is_primary", "position", "created_at")
SELECT gen_random_uuid(), r."tenant_id", r."id", r."guest_id", true, 0, r."created_at"
  FROM "reservation" r
 WHERE NOT EXISTS (
   SELECT 1 FROM "reservation_guest" rg
    WHERE rg."tenant_id" = r."tenant_id" AND rg."reservation_id" = r."id"
 );
-- fase5b:guest-backfill:end
ALTER TABLE "reservation" FORCE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------------
-- Dados: códigos da 5A para os códigos oficiais da FNRH v2.1 (spec 5B, §5.4.3). O que não tem
-- equivalente (motivo OUTRO, transporte OUTRO, documentos fora de CPF e passaporte) fica como
-- está; a validação trata o código inativo como faltante. Transporte: os códigos da 5A já batem.
-- Brasileiro sem país passa a ter 'BR' (a partir da 5B, brasileiro = nacionalidade BR).
-- O link de pré-check-in atual conta como emitido na criação.
-- ---------------------------------------------------------------------------
ALTER TABLE "guest" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "reservation" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "pre_checkin" NO FORCE ROW LEVEL SECURITY;
-- fase5b:domain-map:begin (o teste de schema reexecuta este trecho)
UPDATE "guest"
   SET "gender" = CASE "gender"
                    WHEN 'FEMININO' THEN 'MULHER'
                    WHEN 'MASCULINO' THEN 'HOMEM'
                    WHEN 'NAO_INFORMADO' THEN 'NAOINFORMADO'
                    WHEN 'NAO_BINARIO' THEN 'OUTRO'
                  END
 WHERE "gender" IN ('FEMININO', 'MASCULINO', 'NAO_INFORMADO', 'NAO_BINARIO');
UPDATE "reservation"
   SET "travel_reason" = CASE "travel_reason"
                           WHEN 'LAZER' THEN 'LAZER_FERIAS'
                           WHEN 'EVENTO' THEN 'CONGRESSO_FEIRA'
                           WHEN 'ESTUDOS' THEN 'ESTUDOS_CURSOS'
                         END
 WHERE "travel_reason" IN ('LAZER', 'EVENTO', 'ESTUDOS');
UPDATE "guest" SET "nationality_country" = 'BR'
 WHERE "nationality_type" = 'BRASILEIRO' AND "nationality_country" IS NULL;
UPDATE "pre_checkin" SET "issued_at" = "created_at";
-- fase5b:domain-map:end
ALTER TABLE "guest" FORCE ROW LEVEL SECURITY;
ALTER TABLE "reservation" FORCE ROW LEVEL SECURITY;
ALTER TABLE "pre_checkin" FORCE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------------
-- Isolamento por hotel (RLS ENABLE + FORCE). Os grants de DML para phzm_app vêm do
-- ALTER DEFAULT PRIVILEGES da migration de RLS.
-- ---------------------------------------------------------------------------
ALTER TABLE "reservation_guest" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "reservation_guest" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "reservation_guest"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE "guest_document" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "guest_document" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "guest_document"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE "guest_sensitive" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "guest_sensitive" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "guest_sensitive"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE "fnrh_connection" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "fnrh_connection" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "fnrh_connection"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE "fnrh_submission" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "fnrh_submission" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "fnrh_submission"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE "message_log" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "message_log" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "message_log"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- Um hóspede principal por reserva (fora do Prisma, como em subscription_payment).
CREATE UNIQUE INDEX "reservation_guest_one_primary_uniq" ON "reservation_guest"("tenant_id", "reservation_id")
  WHERE "is_primary";

-- ---------------------------------------------------------------------------
-- Tabelas globais: `fnrh_domain` o app só lê (o job escreve como dono); `whatsapp_suppression`
-- o app não acessa direto, só pelas funções abaixo.
-- ---------------------------------------------------------------------------
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON "fnrh_domain" FROM phzm_app;
REVOKE ALL ON "whatsapp_suppression" FROM phzm_app;

-- As funções SECURITY DEFINER abaixo rodam como dono e leem ou cancelam mensagens sem contexto
-- de hotel. Só o dono, nunca phzm_app. Nenhuma outra policy de dono nas tabelas novas: os jobs
-- descobrem os hotéis por `tenant` e fazem o resto em withTenant.
CREATE POLICY owner_message_lookup ON "message_log" FOR SELECT TO CURRENT_USER USING (true);
CREATE POLICY owner_message_suppress ON "message_log" FOR UPDATE TO CURRENT_USER
  USING (true) WITH CHECK (true);

-- Webhook da Meta: id da mensagem (wamid) -> hotel e id da linha. Devolve só isso.
CREATE OR REPLACE FUNCTION public.message_log_lookup(p_provider_id text)
RETURNS TABLE (tenant_id uuid, id uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT m.tenant_id, m.id FROM public.message_log m WHERE m.provider_message_id = p_provider_id
$$;

REVOKE ALL ON FUNCTION public.message_log_lookup(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.message_log_lookup(text) TO phzm_app;

-- Mensagem recebida: hash do número -> hotel e hóspede da última mensagem de WhatsApp enviada a
-- ele. Devolve só isso.
CREATE OR REPLACE FUNCTION public.whatsapp_inbound_lookup(p_to_lookup text)
RETURNS TABLE (tenant_id uuid, guest_id uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT m.tenant_id, m.guest_id FROM public.message_log m
   WHERE m.to_lookup = p_to_lookup AND m.channel = 'WHATSAPP'
   ORDER BY m.created_at DESC
   LIMIT 1
$$;

REVOKE ALL ON FUNCTION public.whatsapp_inbound_lookup(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.whatsapp_inbound_lookup(text) TO phzm_app;

-- PARAR: vale para todos os hotéis (um remetente só). Grava a supressão e cancela as mensagens de
-- WhatsApp ainda na fila para aquele número, em qualquer hotel.
CREATE OR REPLACE FUNCTION public.whatsapp_suppress(p_to_lookup text)
RETURNS void
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  INSERT INTO public.whatsapp_suppression (to_lookup) VALUES (p_to_lookup) ON CONFLICT DO NOTHING;
  UPDATE public.message_log SET status = 'CANCELLED'
   WHERE to_lookup = p_to_lookup AND channel = 'WHATSAPP' AND status = 'QUEUED';
$$;

REVOKE ALL ON FUNCTION public.whatsapp_suppress(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.whatsapp_suppress(text) TO phzm_app;

-- VOLTAR: apaga a supressão.
CREATE OR REPLACE FUNCTION public.whatsapp_unsuppress(p_to_lookup text)
RETURNS void
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  DELETE FROM public.whatsapp_suppression WHERE to_lookup = p_to_lookup;
$$;

REVOKE ALL ON FUNCTION public.whatsapp_unsuppress(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.whatsapp_unsuppress(text) TO phzm_app;

CREATE OR REPLACE FUNCTION public.whatsapp_is_suppressed(p_to_lookup text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (SELECT 1 FROM public.whatsapp_suppression s WHERE s.to_lookup = p_to_lookup)
$$;

REVOKE ALL ON FUNCTION public.whatsapp_is_suppressed(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.whatsapp_is_suppressed(text) TO phzm_app;

-- ---------------------------------------------------------------------------
-- Domínios oficiais do manual da API FNRH v2.1 (docs/superpowers/refs/), para tudo funcionar sem
-- credencial. O rótulo em português vem do mapa local; aqui o label é o próprio código. O job
-- `fnrh.domains-refresh` atualiza depois (nunca apaga).
-- ---------------------------------------------------------------------------
INSERT INTO "fnrh_domain" ("domain", "code", "label")
SELECT d.domain, c.code, c.code
  FROM (VALUES
    ('pessoas/generos', ARRAY['HOMEM', 'MULHER', 'OUTRO', 'NAOINFORMADO']),
    ('fnrh/motivos_viagem', ARRAY['COMPRAS', 'CONGRESSO_FEIRA', 'ESTUDOS_CURSOS', 'LAZER_FERIAS',
                                  'NEGOCIOS', 'PARENTES_AMIGOS', 'RELIGIAO', 'SAUDE']),
    ('fnrh/meios_transporte', ARRAY['ONIBUS', 'AUTOMOVEL', 'AVIAO', 'MOTO', 'NAVIO_BARCO', 'PE',
                                    'TREM', 'BICICLETA']),
    ('pessoas/tipos_documento', ARRAY['CPF', 'PASSAPORTE']),
    ('pessoas/racas', ARRAY['AMARELA', 'BRANCA', 'INDIGENA', 'PARDA', 'PRETA', 'NAOINFORMAR']),
    ('pessoas/opcao_deficiencia', ARRAY['SIM', 'NAO', 'NAOINFORMAR']),
    ('pessoas/tipos_deficiencia', ARRAY['FISICA', 'AUDITIVA_SURDEZ', 'VISUAL', 'INTELECTUAL',
                                        'MULTIPLA']),
    ('hospedes/situacoes', ARRAY['PRECHECKIN_NAOVINCULADO', 'PRECHECKIN_PENDENTE',
                                 'PRECHECKIN_REALIZADO', 'CHECKIN_REALIZADO',
                                 'CHECKOUT_REALIZADO', 'NOSHOW', 'CANCELADO']),
    ('reservas/situacoes', ARRAY['CRIADA', 'EM_ANDAMENTO', 'CONCLUIDA', 'NOSHOW', 'CANCELADA'])
  ) AS d(domain, codes)
  CROSS JOIN LATERAL unnest(d.codes) AS c(code)
ON CONFLICT ("domain", "code") DO NOTHING;
