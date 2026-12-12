import { readFileSync } from "node:fs";
import Database from "better-sqlite3";
import { expect, test } from "vitest";

test("tracks each dirty interval across migration, scans, staging and cleanup", () => {
  const db = new Database(":memory:");
  try {
    db.exec(`
      CREATE TABLE Worktree (
        id TEXT PRIMARY KEY,
        hasStagedChanges BOOLEAN NOT NULL DEFAULT false,
        hasUnstagedChanges BOOLEAN NOT NULL DEFAULT false,
        updatedAt DATETIME NOT NULL
      );
      INSERT INTO Worktree VALUES ('existing', 0, 1, 1), ('clean', 0, 0, 1);
    `);
    db.exec(
      readFileSync(
        "prisma/migrations/20261212153000_worktree_dirty_since/migration.sql",
        "utf8",
      ),
    );
    const dirtySince = db
      .prepare("SELECT dirtySince FROM Worktree WHERE id = ?")
      .pluck();
    expect(dirtySince.get("existing")).toBe(1);
    expect(dirtySince.get("clean")).toBeNull();

    db.exec(`
      INSERT INTO Worktree (id, hasStagedChanges, updatedAt) VALUES ('new', 1, 2);
      UPDATE Worktree SET hasUnstagedChanges = 1, updatedAt = 3 WHERE id = 'existing';
      UPDATE Worktree SET hasStagedChanges = 1, hasUnstagedChanges = 0, updatedAt = 4 WHERE id = 'existing';
    `);
    expect(dirtySince.get("new")).toBe(2);
    expect(dirtySince.get("existing")).toBe(1);

    db.exec(
      "UPDATE Worktree SET hasStagedChanges = 0, updatedAt = 5 WHERE id = 'existing'",
    );
    expect(dirtySince.get("existing")).toBeNull();
    db.exec(
      "UPDATE Worktree SET hasUnstagedChanges = 1, updatedAt = 6 WHERE id = 'existing'",
    );
    expect(dirtySince.get("existing")).toBe(6);
  } finally {
    db.close();
  }
});
