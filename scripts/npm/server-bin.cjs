#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const os = require("node:os");
const path = require("node:path");

const packageRoot = path.join(__dirname, "..");
const packageManifest = require(path.join(packageRoot, "package.json"));

process.env.AIDE_VERSION ||= packageManifest.version;

process.env.HOSTNAME ||= "127.0.0.1";
process.env.PORT ||= "3090";
process.env.AGENT_WS_HOSTNAME ||= "127.0.0.1";
process.env.AGENT_WS_PORT ||= "3091";
process.env.DATABASE_URL ||= `file:${path.join(
  os.homedir(),
  ".ai-development-environment",
  "production.db",
)}`;

// The migration process and the standalone server use different working
// directories. Resolve a relative SQLite path once, before starting either.
const database = process.env.DATABASE_URL.match(/^file:(.+)$/i)?.[1];
if (database && database !== ":memory:" && !path.isAbsolute(database))
  process.env.DATABASE_URL = `file:${path.resolve(database)}`;

const prismaCli = require.resolve("prisma/build/index.js");
const migrate = spawnSync(process.execPath, [prismaCli, "migrate", "deploy"], {
  cwd: path.join(packageRoot, "prisma-runtime"),
  stdio: "inherit",
});
if (migrate.status !== 0) {
  console.error(
    "ai-development-environment: database migration failed; not starting server",
  );
  process.exit(migrate.status ?? 1);
}

require(path.join(packageRoot, "standalone", "server.js"));
