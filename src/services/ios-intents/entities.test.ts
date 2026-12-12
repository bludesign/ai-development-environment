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
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { PrismaClient } from "@/generated/prisma/client";
import type { ServerServices } from "@/services/server-services";
import { findEntities } from "./entities";

const getPrismaClient = vi.hoisted(() => vi.fn());
vi.mock("@/data/prisma-client", () => ({ getPrismaClient }));

const directory = mkdtempSync(join(tmpdir(), "intent-entities-"));
const path = join(directory, "test.db");
const db = new PrismaClient({
  adapter: new PrismaBetterSqlite3({ url: path }),
});
const lookup = async (query: unknown, services: object = {}) =>
  (await findEntities(query, services as ServerServices)).items;

beforeAll(() => {
  const database = new Database(path);
  try {
    database.transaction(() => {
      for (const migration of readdirSync("prisma/migrations").toSorted()) {
        const file = join("prisma/migrations", migration, "migration.sql");
        if (existsSync(file)) database.exec(readFileSync(file, "utf8"));
      }
    })();
  } finally {
    database.close();
  }
  getPrismaClient.mockResolvedValue(db);
}, 60_000);

afterAll(async () => {
  await db.$disconnect();
  rmSync(directory, { recursive: true, force: true });
});

test("saved GitLab discussions resolve individually across projects, omitting missing requests and retaining duplicate keys", async () => {
  const comments = vi.fn(async ({ projectId, iid, discussionId }) => {
    if (projectId === "missing")
      throw Object.assign(new Error("Missing"), {
        name: "GitLabRequestError",
        statusCode: 404,
      });
    return {
      threads: [
        {
          mergeRequest: { projectId, iid },
          discussion: {
            id: discussionId,
            notes: [{ resolvable: true, resolved: false }],
          },
        },
      ],
    };
  });
  const keys = [
    "gitlab-discussion:8:4:alpha",
    "gitlab-discussion:missing:1:gone",
    "gitlab-discussion:7:3:b%3A1",
    "gitlab-discussion:8:4:alpha",
  ];
  const rows = await lookup({ keys }, { gitLabService: { comments } });
  expect(rows.map((row) => row.key)).toEqual([keys[0], keys[2], keys[0]]);
  expect(comments).toHaveBeenCalledTimes(3);
  expect(comments).toHaveBeenCalledWith(
    expect.objectContaining({ projectId: "7", iid: 3, discussionId: "b:1" }),
  );
});

test("large saved cache batches use bounded lookups without listing unrelated entries", async () => {
  let active = 0,
    peak = 0;
  const getCacheEntry = vi.fn(async (id: string) => {
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    return id === "4" ? null : { id, updatedAt: 1700000000000 };
  });
  const keys = Array.from({ length: 13 }, (_, i) => "actions-cache-entry:" + i);
  const items = await lookup(
    { keys: [...keys, keys[0]] },
    { cacheServerService: { getCacheEntry } },
  );
  expect(items.map((item) => item.key)).toEqual([
    ...keys.filter((key) => key !== keys[4]),
    keys[0],
  ]);
  expect(getCacheEntry).toHaveBeenCalledTimes(keys.length);
  expect(peak).toBeLessThanOrEqual(4);
});

test("agent status filters account for heartbeat intervals, timeouts and explicit disconnects", async () => {
  const now = Date.now();
  await db.agent.createMany({
    data: [
      {
        id: "online",
        lastSeenAt: new Date(now - 60000),
        heartbeatIntervalSeconds: 60,
      },
      {
        id: "stale",
        lastSeenAt: new Date(now - 60000),
        heartbeatIntervalSeconds: 10,
      },
      {
        id: "disconnected",
        lastSeenAt: new Date(now),
        disconnectedAt: new Date(now),
      },
    ].map((row) => ({
      ...row,
      name: row.id,
      hostname: "host",
      version: "1",
      osVersion: "1",
      architecture: "arm64",
      capabilitiesJson: "[]",
      secretHash: row.id,
    })),
  });
  const byStatus = async (status: string) =>
    (await lookup({ kind: "agent", status })).map((item) => item.key).sort();
  expect(await byStatus("online")).toEqual(["agent:online"]);
  expect(await byStatus("offline")).toEqual([
    "agent:disconnected",
    "agent:stale",
  ]);
});

test("Jira status comes from the most recently fetched ticket payload", async () => {
  const data = (name: string) =>
    JSON.stringify({ fields: { status: { name } } });
  await db.jiraCachedTicket.createMany({
    data: [true, false].map((summaryNewer, index) => ({
      issueKey: "PRJ-" + (index + 1),
      projectKey: "PRJ",
      detailJson: data("Open"),
      detailFetchedAt: new Date(summaryNewer ? 1000 : 2000),
      summaryJson: data("Done"),
      summaryFetchedAt: new Date(summaryNewer ? 2000 : 1000),
    })),
  });
  expect(await lookup({ kind: "ticket", status: "done" })).toMatchObject([
    { key: "ticket:PRJ-1", status: "Done" },
  ]);
  expect(await lookup({ kind: "ticket", status: "open" })).toMatchObject([
    { key: "ticket:PRJ-2", status: "Open" },
  ]);
});

test("search includes older workflow runs, nested CI jobs and inventory after more than 100 nonmatches", async () => {
  const history = Array.from({ length: 105 }, (_, i) => ({
    id: String(i + 1),
    updatedAt: new Date(i < 2 ? 1000 : 2000),
  }));
  await db.workflow.create({
    data: {
      id: "wf",
      name: "Checks",
      draftDefinitionJson: "{}",
      versions: {
        create: {
          id: "v",
          version: 1,
          name: "Checks",
          definitionJson: "{}",
          contentHash: "hash",
        },
      },
    },
  });
  await db.workflowRun.createMany({
    data: history.map((row) => ({
      ...row,
      displayNumber: row.id === "1" ? 42 : 1000 + Number(row.id),
      workflowId: "wf",
      versionId: "v",
      idempotencyKey: row.id,
      triggerKind: "MANUAL",
      triggerSubjectKey: "test",
      triggerPayloadJson: "{}",
      sessionDataJson: "{}",
    })),
  });
  await db.commandRun.createMany({
    data: history.map((row) => ({
      ...row,
      displayNumber: 4499 + Number(row.id),
      idempotencyKey: row.id,
      snapshotName: "test",
      snapshotScript: "",
      snapshotTargetKind: "AGENT",
      agentName: "test",
      agentHostname: "host",
    })),
  });
  await db.signingOperation.createMany({
    data: history.map((row) => ({
      ...row,
      kind: "INSTALL",
      status: row.id === "2" ? "FAILED" : "SUCCEEDED",
    })),
  });
  await db.gitLabPipelineSnapshot.create({
    data: {
      id: "snapshot",
      projectId: "7",
      headSha: "abc",
      status: "FAILED",
      lastObservedAt: new Date(),
      records: {
        createMany: {
          data: history.map((row) => ({
            ...row,
            pipelineId: row.id,
            ref: "main",
            status: "FAILED",
            webUrl: "https://example.test",
            source: "push",
            lastObservedAt: new Date(),
            jobsJson:
              row.id === "2"
                ? JSON.stringify([
                    { id: "job", name: "Validation", status: "FAILED" },
                  ])
                : "[]",
          })),
        },
      },
    },
  });
  expect(
    await lookup({ kind: "workflow-run", query: "#42", limit: 1 }),
  ).toMatchObject([{ key: "workflow-run:1" }]);
  expect(
    await lookup({ kind: "command-run", query: "#4500", limit: 1 }),
  ).toMatchObject([{ key: "command-run:1" }]);
  expect(
    await lookup({ kind: "signing-operation", status: "FAILED", limit: 1 }),
  ).toMatchObject([{ key: "signing-operation:2" }]);
  expect(
    await lookup({ kind: "gitlab-job", query: "validation", limit: 1 }),
  ).toMatchObject([{ key: "gitlab-job:7:2:job" }]);
});
