-- Keep retention independent of the size of the retained history. A source
-- has a counter even when settings have never been opened or it has no rows.
CREATE TABLE "TelemetryEntryCount" (
    "entryType" TEXT NOT NULL PRIMARY KEY,
    "rowCount" BIGINT NOT NULL CHECK ("rowCount" >= 0)
);

CREATE TRIGGER "TelemetryEntry_count_insert"
AFTER INSERT ON "TelemetryEntry"
BEGIN
  UPDATE "TelemetryEntryCount" SET "rowCount" = "rowCount" + 1
  WHERE "entryType" = NEW."entryType";
END;

CREATE TRIGGER "TelemetryEntry_count_delete"
AFTER DELETE ON "TelemetryEntry"
BEGIN
  UPDATE "TelemetryEntryCount" SET "rowCount" = "rowCount" - 1
  WHERE "entryType" = OLD."entryType";
END;

CREATE TRIGGER "TelemetryEntry_count_update"
AFTER UPDATE OF "entryType" ON "TelemetryEntry"
WHEN OLD."entryType" <> NEW."entryType"
BEGIN
  UPDATE "TelemetryEntryCount" SET "rowCount" = "rowCount" - 1
  WHERE "entryType" = OLD."entryType";
  UPDATE "TelemetryEntryCount" SET "rowCount" = "rowCount" + 1
  WHERE "entryType" = NEW."entryType";
END;

-- Only the two limited sources participate. Separators never affect a count.
INSERT INTO "TelemetryEntryCount" ("entryType", "rowCount") VALUES
  ('CONSOLE', (SELECT COUNT(*) FROM "TelemetryEntry" WHERE "entryType" = 'CONSOLE')),
  ('ANALYTICS', (SELECT COUNT(*) FROM "TelemetryEntry" WHERE "entryType" = 'ANALYTICS'));
