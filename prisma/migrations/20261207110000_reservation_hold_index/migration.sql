-- Job de expiração (a cada minuto): só as PENDING com prazo interessam.
CREATE INDEX "reservation_hold_expires_at_pending_idx" ON "reservation" ("hold_expires_at") WHERE "status" = 'PENDING';
