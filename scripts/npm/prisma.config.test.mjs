import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

test("prepares a private SQLite database on first boot and preserves it on restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aide-first-boot-"));
  const database = join(directory, "data", "production.db");
  const configure = () =>
    execFileSync(process.execPath, ["scripts/npm/prisma.config.cjs"], {
      env: { ...process.env, DATABASE_URL: `file:${database}` },
    });
  try {
    configure();
    const file = await stat(database);
    expect(file.size).toBe(0);
    if (process.platform !== "win32") expect(file.mode & 0o077).toBe(0);
    await writeFile(database, "existing data");
    configure();
    expect(await readFile(database, "utf8")).toBe("existing data");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
