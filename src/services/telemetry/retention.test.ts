// @vitest-environment node
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import Database from "better-sqlite3";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import { PrismaClient } from "@/generated/prisma/client";
import {
  agentEventBus,
  TELEMETRY_CHANGED_TOPIC,
  TELEMETRY_INGESTED_TOPIC,
  TELEMETRY_SETTINGS_CHANGED_TOPIC,
} from "@/services/agent-control";
import { TelemetryService } from "./telemetry.service";

const getPrismaClient = vi.hoisted(() => vi.fn());
vi.mock("@/data/prisma-client", () => ({ getPrismaClient }));

const directory = mkdtempSync(join(tmpdir(), "aide-telemetry-retention-"));
const databasePath = join(directory, "telemetry.db");
const db = new PrismaClient({
  adapter: new PrismaBetterSqlite3({ url: databasePath }),
});
const service = new TelemetryService();
const ip = "203.0.113.7";

beforeAll(async () => {
  const database = new Database(":memory:");
  try {
    for (const migration of readdirSync("prisma/migrations").sort()) {
      const sql = join("prisma/migrations", migration, "migration.sql");
      if (existsSync(sql)) database.exec(readFileSync(sql, "utf8"));
    }
    await database.backup(databasePath);
  } finally {
    database.close();
  }
  getPrismaClient.mockResolvedValue(db);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await db.telemetryEntry.deleteMany();
  await db.telemetrySettings.deleteMany();
});

afterAll(async () => {
  await db.$disconnect();
  rmSync(directory, { recursive: true, force: true });
});

function consoleLogs(...times: number[]) {
  return service.ingestConsole(
    times.map((time) => ({
      time: new Date(time).toISOString(),
      message: `log ${time}`,
      level: "debug",
      category: "test",
      buildId: `build-${time}`,
      sessionId: `session-${time}`,
      attributes: {},
    })),
    ip,
  );
}

function analytics(...times: number[]) {
  return service.ingestAnalytics(
    times.map((time) => ({
      time: new Date(time).toISOString(),
      eventName: `event ${time}`,
      kind: "product",
      screenName: "Home",
      buildId: `build-${time}`,
      sessionId: `session-${time}`,
      defaultParameters: {},
      additionalParameters: { privateValue: "excluded from workflow events" },
    })),
    ip,
  );
}

async function retainedIds() {
  const rows = await db.telemetryEntry.findMany({
    select: { id: true },
    orderBy: [{ clientTime: "desc" }, { receivedAt: "desc" }, { id: "desc" }],
  });
  return rows.map(({ id }) => id);
}

test("upgrading preserves existing collection flags and history without setting limits", () => {
  const old = new Database(":memory:");
  try {
    old.exec(
      readFileSync(
        "prisma/migrations/20260720180000_add_observability_timelines/migration.sql",
        "utf8",
      ),
    );
    old.exec(`
      INSERT INTO TelemetrySettings (id, consoleCollectionEnabled, updatedAt)
      VALUES ('default', 0, CURRENT_TIMESTAMP);
      INSERT INTO TelemetryEntry (id, entryType, clientTime, updatedAt)
      VALUES ('existing', 'CONSOLE', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
    `);
    old.exec(
      readFileSync(
        "prisma/migrations/20261224000000_telemetry_row_limits/migration.sql",
        "utf8",
      ),
    );
    expect(old.prepare("SELECT * FROM TelemetrySettings").get()).toMatchObject({
      consoleCollectionEnabled: 0,
      analyticsCollectionEnabled: 1,
      consoleRowLimit: null,
      analyticsRowLimit: null,
    });
    expect(old.prepare("SELECT id FROM TelemetryEntry").all()).toEqual([
      { id: "existing" },
    ]);
  } finally {
    old.close();
  }
});

test("defaults to unlimited, preserves omitted limits and clears each independently", async () => {
  expect(await service.settings()).toMatchObject({
    consoleRowLimit: null,
    analyticsRowLimit: null,
  });
  await consoleLogs(1, 2, 3);
  await analytics(4, 5);
  expect(await db.telemetryEntry.count()).toBe(5);
  await service.saveSettings({ consoleRowLimit: 2, analyticsRowLimit: 1 });
  expect(
    await service.saveSettings({ consoleCollectionEnabled: false }),
  ).toMatchObject({
    consoleRowLimit: 2,
    analyticsRowLimit: 1,
  });
  expect(
    await service.saveSettings({
      consoleRowLimit: null,
      consoleCollectionEnabled: true,
    }),
  ).toMatchObject({
    consoleRowLimit: null,
    analyticsRowLimit: 1,
  });
  await consoleLogs(6, 7);
  await analytics(8, 9);
  expect(await service.timeline({ view: "CONSOLE" })).toMatchObject({
    totalCount: 4,
  });
  expect(await service.timeline({ view: "ANALYTICS" })).toMatchObject({
    totalCount: 1,
  });
  await service.saveSettings({ analyticsRowLimit: null });
  await analytics(10);
  expect(await db.telemetryEntry.count()).toBe(6);
});

test("an unconfirmed increase cannot lower a limit changed on another device", async () => {
  await service.saveSettings({ consoleRowLimit: 2 });
  await service.saveSettings({
    consoleRowLimit: 3,
    preventRowLimitReduction: true,
  });
  await consoleLogs(1, 2, 3);
  for (const current of [3, null]) {
    await service.saveSettings({ consoleRowLimit: current });
    await expect(
      service.saveSettings({
        consoleRowLimit: 2,
        analyticsCollectionEnabled: false,
        preventRowLimitReduction: true,
      }),
    ).rejects.toThrow(/Row limits changed/);
    expect(await service.settings()).toMatchObject({
      consoleRowLimit: current,
      analyticsCollectionEnabled: true,
    });
    expect(await db.telemetryEntry.count()).toBe(3);
  }
});

test("lowering a paused source trims only that source in timeline order and preserves separators", async () => {
  await service.saveSettings({
    consoleRowLimit: 5,
    consoleCollectionEnabled: false,
  });
  const consoleEntry = {
    entryType: "CONSOLE",
    clientTime: new Date(3),
    receivedAt: new Date(10),
  };
  await db.telemetryEntry.createMany({
    data: [
      {
        ...consoleEntry,
        id: "z",
        clientTime: new Date(1),
        receivedAt: new Date(30),
      },
      { ...consoleEntry, id: "y", receivedAt: new Date(9) },
      { ...consoleEntry, id: "a", highlightColor: "blue" },
      { ...consoleEntry, id: "b" },
      { ...consoleEntry, id: "newest", clientTime: new Date(4) },
      { id: "other", entryType: "ANALYTICS", clientTime: new Date(2) },
      {
        id: "marker",
        entryType: "SEPARATOR",
        separatorKind: "MANUAL",
        clientTime: new Date(1),
      },
      {
        id: "run",
        entryType: "SEPARATOR",
        separatorKind: "BUILD_RUN",
        clientTime: new Date(0),
      },
    ],
  });
  const publish = vi.spyOn(agentEventBus, "publish");
  await service.saveSettings({ consoleRowLimit: 2 });
  expect(publish).toHaveBeenCalledWith(
    TELEMETRY_SETTINGS_CHANGED_TOPIC,
    expect.anything(),
  );
  expect(publish).toHaveBeenCalledWith(
    TELEMETRY_CHANGED_TOPIC,
    expect.objectContaining({
      reason: "CLEARED",
      views: ["CONSOLE", "UNIFIED"],
    }),
  );
  expect(await consoleLogs(5)).toEqual({ collected: false, items: [] });
  expect(await retainedIds()).toEqual([
    "newest",
    "b",
    "other",
    "marker",
    "run",
  ]);
});

test("oversized and late batches acknowledge every item and keep the newest rows per source", async () => {
  await service.saveSettings({ consoleRowLimit: 2, analyticsRowLimit: 1 });
  const publish = vi.spyOn(agentEventBus, "publish");
  const logs = await consoleLogs(4, 1, 3);
  const events = await analytics(2, 5);
  expect(logs.items).toHaveLength(3);
  expect(events.items).toHaveLength(2);
  // Even the evicted event reaches workflows, without private parameters or IP.
  expect(publish).toHaveBeenCalledWith(
    TELEMETRY_INGESTED_TOPIC,
    [2, 5].map((time, index) => ({
      id: events.items[index].id,
      entryType: "ANALYTICS",
      clientTime: new Date(time),
      receivedAt: new Date(events.items[index].receivedAt),
      message: null,
      level: null,
      category: null,
      eventName: `event ${time}`,
      eventKind: "product",
      screenName: "Home",
      buildId: `build-${time}`,
      sessionId: `session-${time}`,
    })),
  );
  expect(publish).toHaveBeenCalledWith(
    TELEMETRY_CHANGED_TOPIC,
    expect.objectContaining({
      reason: "INGESTED",
      ids: events.items.map(({ id }) => id),
      views: ["ANALYTICS", "UNIFIED"],
    }),
  );
  await analytics(1);
  expect(await retainedIds()).toEqual([
    events.items[1].id,
    logs.items[0].id,
    logs.items[2].id,
  ]);
  expect(await service.timeline({ view: "UNIFIED" })).toMatchObject({
    matchingCount: 3,
    totalCount: 3,
  });
});

test("concurrent ingestion and a lower limit leave the newest rows across all batches", async () => {
  await service.saveSettings({ consoleRowLimit: 5 });
  await Promise.all([
    consoleLogs(1, 6),
    service.saveSettings({ consoleRowLimit: 2 }),
    consoleLogs(2, 5),
    consoleLogs(3, 4),
  ]);
  const page = await service.timeline({ view: "CONSOLE" });
  expect(page.items.map((row) => row.message)).toEqual(["log 6", "log 5"]);
});

test("retention spans multiple timeline pages and starts deleting only above the limit", async () => {
  await service.saveSettings({ consoleRowLimit: 501 });
  await consoleLogs(...Array.from({ length: 500 }, (_, i) => i + 1));
  await consoleLogs(501);
  expect(await db.telemetryEntry.count()).toBe(501);
  await consoleLogs(502);
  const first = await service.timeline({ view: "CONSOLE", first: 500 });
  expect(first.totalCount).toBe(501);
  expect(first.nextCursor).toBeTruthy();
  const last = await service.timeline({
    view: "CONSOLE",
    after: first.nextCursor,
  });
  expect(last.items.map((row) => row.message)).toEqual(["log 2"]);
  await service.saveSettings({ consoleRowLimit: 1 });
  expect(await retainedIds()).toEqual([first.items[0].id]);
});

test.each([0, -1, 1.5, 2_147_483_648, NaN])(
  "rejects invalid limit %s without partially applying settings",
  async (limit) => {
    await consoleLogs(1, 2);
    await expect(
      service.saveSettings({ consoleRowLimit: 1, analyticsRowLimit: limit }),
    ).rejects.toThrow();
    await expect(
      service.saveSettings({ consoleRowLimit: limit }),
    ).rejects.toThrow();
    expect(await service.settings()).toMatchObject({
      consoleRowLimit: null,
      analyticsRowLimit: null,
    });
    expect(await db.telemetryEntry.count()).toBe(2);
  },
);

test("failed pruning rolls back both settings changes and new batches without broadcasting", async () => {
  await service.saveSettings({ analyticsRowLimit: 2 });
  const existing = await analytics(2, 1);
  const publish = vi.spyOn(agentEventBus, "publish");
  await db.$executeRaw`CREATE TRIGGER reject_delete BEFORE DELETE ON TelemetryEntry
    BEGIN SELECT RAISE(ABORT, 'blocked'); END`;
  try {
    await expect(
      service.saveSettings({ analyticsRowLimit: 1 }),
    ).rejects.toThrow();
    expect((await service.settings()).analyticsRowLimit).toBe(2);
    await expect(analytics(3)).rejects.toThrow();
    expect(await retainedIds()).toEqual(existing.items.map(({ id }) => id));
    expect(publish).not.toHaveBeenCalled();
  } finally {
    await db.$executeRaw`DROP TRIGGER reject_delete`;
  }
});
