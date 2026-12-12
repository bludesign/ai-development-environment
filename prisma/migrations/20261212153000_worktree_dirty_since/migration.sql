ALTER TABLE "Worktree" ADD COLUMN "dirtySince" DATETIME;

-- The last saved observation is the best available baseline for existing changes.
UPDATE "Worktree" SET "dirtySince" = "updatedAt"
WHERE "hasStagedChanges" OR "hasUnstagedChanges";

-- Inventory, activity and Git job results can each write either flag.
-- Use the server's write time and keep it through scans and staging changes.
CREATE TRIGGER "Worktree_dirty_since_insert"
AFTER INSERT ON "Worktree"
WHEN NEW."hasStagedChanges" OR NEW."hasUnstagedChanges"
BEGIN
  UPDATE "Worktree" SET "dirtySince" = NEW."updatedAt" WHERE "id" = NEW."id";
END;

CREATE TRIGGER "Worktree_dirty_since_update"
AFTER UPDATE OF "hasStagedChanges", "hasUnstagedChanges" ON "Worktree"
WHEN (OLD."hasStagedChanges" OR OLD."hasUnstagedChanges")
  <> (NEW."hasStagedChanges" OR NEW."hasUnstagedChanges")
BEGIN
  UPDATE "Worktree"
  SET "dirtySince" = CASE
    WHEN NEW."hasStagedChanges" OR NEW."hasUnstagedChanges" THEN NEW."updatedAt"
    ELSE NULL
  END
  WHERE "id" = NEW."id";
END;
