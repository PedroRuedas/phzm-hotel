-- CreateIndex
CREATE INDEX "reservation_tenant_id_channel_consent_at_idx" ON "reservation"("tenant_id", "channel", "consent_at");
