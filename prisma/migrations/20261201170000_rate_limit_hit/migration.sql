-- ---------------------------------------------------------------------------
-- Limitador de tentativas (spec §12), global: sem tenant e sem RLS. As chaves
-- são do tipo 'signin:email:<email>' ou 'signup:ip:<ip>'; nunca dados de hóspede.
-- Os grants para phzm_app (tabela e sequência) vêm do ALTER DEFAULT PRIVILEGES
-- da migration de RLS; esta migration deve rodar com o mesmo papel owner.
-- ---------------------------------------------------------------------------
CREATE TABLE "rate_limit_hit" (
    "id" BIGSERIAL NOT NULL,
    "key" TEXT NOT NULL,
    "hit_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "rate_limit_hit_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "rate_limit_hit_key_hit_at_idx" ON "rate_limit_hit"("key", "hit_at");
