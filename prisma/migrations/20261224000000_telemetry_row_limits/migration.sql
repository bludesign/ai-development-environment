-- Existing installations retain all history until a limit is explicitly set.
ALTER TABLE "TelemetrySettings" ADD COLUMN "consoleRowLimit" INTEGER;
ALTER TABLE "TelemetrySettings" ADD COLUMN "analyticsRowLimit" INTEGER;

-- Include the timeline's tie-breaker for indexed per-source retention.
CREATE INDEX "TelemetryEntry_entryType_clientTime_receivedAt_id_idx" ON "TelemetryEntry"("entryType", "clientTime", "receivedAt", "id");
DROP INDEX "TelemetryEntry_entryType_clientTime_receivedAt_idx";
