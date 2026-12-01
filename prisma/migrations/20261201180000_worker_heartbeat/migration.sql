-- ---------------------------------------------------------------------------
-- Batimento do worker de jobs, global: sem tenant e sem RLS. Uma única linha
-- (id = 1) guarda o último instante em que o job de heartbeat rodou; o health
-- check lê daqui. Os grants para phzm_app vêm do ALTER DEFAULT PRIVILEGES da
-- migration de RLS; esta migration deve rodar com o mesmo papel owner.
-- ---------------------------------------------------------------------------
CREATE TABLE "worker_heartbeat" (
    "id" INTEGER NOT NULL,
    "beat_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "worker_heartbeat_pkey" PRIMARY KEY ("id")
);
