// @vitest-environment node
import { readFileSync } from "node:fs";
import Database from "better-sqlite3";
import { expect, test } from "vitest";

test("preserves active and completed Worktrees batches when adding the Action Center surface", () => {
  const db = new Database(":memory:");
  try {
    db.exec(`CREATE TABLE WorktreeAutoMerge (id TEXT PRIMARY KEY);
      CREATE TABLE GitLabMergeOperation (id TEXT PRIMARY KEY);`);
    db.exec(
      readFileSync(
        "prisma/migrations/20261111100000_bulk_merge/migration.sql",
        "utf8",
      ),
    );
    db.exec(`INSERT INTO WorktreeMergeBatch (id, requestId, fingerprint, appId, status, updatedAt)
      VALUES ('1', 'first', 'abc', NULL, 'ACTIVE', CURRENT_TIMESTAMP),
             ('2', 'second', 'def', 'portal', 'COMPLETED', CURRENT_TIMESTAMP)`);
    db.exec(
      readFileSync(
        "prisma/migrations/20261217210000_action_center_bulk_merge/migration.sql",
        "utf8",
      ),
    );
    expect(
      db
        .prepare(
          "SELECT surface, appId, status, fingerprint FROM WorktreeMergeBatch ORDER BY id",
        )
        .all(),
    ).toEqual([
      {
        surface: "WORKTREES",
        appId: null,
        status: "ACTIVE",
        fingerprint: "abc",
      },
      {
        surface: "WORKTREES",
        appId: "portal",
        status: "COMPLETED",
        fingerprint: "def",
      },
    ]);
  } finally {
    db.close();
  }
});
