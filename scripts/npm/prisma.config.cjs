const fs = require("node:fs");
const path = require("node:path");
const { defineConfig } = require("prisma/config");

// The SQLite schema engine can fail before the first migration when the
// database doesn't exist. Create it privately, without truncating existing data.
const url = process.env.DATABASE_URL;
const database = url?.match(/^file:(.+)$/i)?.[1];
if (database && path.isAbsolute(database)) {
  fs.mkdirSync(path.dirname(database), { recursive: true, mode: 0o700 });
  fs.closeSync(fs.openSync(database, "a", 0o600));
}

module.exports = defineConfig({
  schema: path.join(__dirname, "prisma", "schema.prisma"),
  datasource: { url },
});
