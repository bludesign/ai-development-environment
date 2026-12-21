// @vitest-environment node
import { readFileSync } from "node:fs";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { PrismaClient } from "@/generated/prisma/client";
import { ActionCenterService } from "./action-center.service";

const getPrismaClient = vi.hoisted(() => vi.fn());
vi.mock("@/data/prisma-client", () => ({ getPrismaClient }));

let prisma: PrismaClient;
beforeEach(async () => {
  prisma = new PrismaClient({
    adapter: new PrismaBetterSqlite3({ url: ":memory:" }),
  });
  await prisma.$executeRawUnsafe(
    `CREATE TABLE ActionCenterSettings (id TEXT PRIMARY KEY, maximumRequestAgeDays INTEGER NOT NULL DEFAULT 30, showMyRequestsInSidebar BOOLEAN NOT NULL DEFAULT true, showReviewRequestsInSidebar BOOLEAN NOT NULL DEFAULT true, updatedAt DATETIME NOT NULL)`,
  );
  await prisma.$executeRawUnsafe(
    "INSERT INTO ActionCenterSettings VALUES ('default', 15, 0, 1, '2026-10-29T12:00:00Z')",
  );
  for (const path of [
    "prisma/migrations/20261030120000_action_center_sidebar_preferences/migration.sql",
    "prisma/migrations/20261212120000_action_center_dirty_worktrees/migration.sql",
    "prisma/migrations/20261217190000_action_center_worktrees_without_request/migration.sql",
    "prisma/migrations/20261221180000_pipeline_scope_settings/migration.sql",
  ]) {
    const migration = readFileSync(path, "utf8");
    for (const statement of migration.split(";").filter((sql) => sql.trim()))
      await prisma.$executeRawUnsafe(statement);
  }
  await prisma.$executeRawUnsafe(
    'ALTER TABLE "ActionCenterSettings" ADD COLUMN "hideUnapprovedRequestsInSidebar" BOOLEAN NOT NULL DEFAULT true',
  );
  await prisma.$executeRawUnsafe(
    'ALTER TABLE "ActionCenterSettings" ADD COLUMN "hideRunningPipelineRequestsInSidebar" BOOLEAN NOT NULL DEFAULT true',
  );
  getPrismaClient.mockResolvedValue(prisma);
});
afterEach(async () => {
  await prisma.$disconnect();
});

test("migration leaves worktree cards off and preserves existing request settings", async () => {
  expect(await new ActionCenterService().settings()).toMatchObject({
    maximumRequestAgeDays: 15,
    showMyRequestsInSidebar: false,
    showReviewRequestsInSidebar: true,
    confirmClearAllNotifications: true,
    showIntegrationCountsInSidebar: true,
    showAllPipelines: false,
    includeCheckedOutBranches: false,
    showWorktreeCountsInSidebar: true,
    showDirtyWorktreesInActionCenter: false,
    showDirtyWorktreesInSidebar: true,
    showWorktreesWithoutRequestInActionCenter: false,
    showWorktreesWithoutRequestInSidebar: true,
  });
});

test("persists preferences, streams changes, and preserves them for clients sending the original input", async () => {
  const service = new ActionCenterService();
  const input = {
    maximumRequestAgeDays: 30,
    showMyRequestsInSidebar: true,
    showReviewRequestsInSidebar: true,
  };
  const events = service.subscribeSettings();
  try {
    const saved = await service.saveSettings({
      ...input,
      confirmClearAllNotifications: false,
      showIntegrationCountsInSidebar: false,
      showAllPipelines: true,
      includeCheckedOutBranches: true,
      showWorktreeCountsInSidebar: false,
      showDirtyWorktreesInActionCenter: true,
      showDirtyWorktreesInSidebar: false,
      showWorktreesWithoutRequestInActionCenter: true,
      showWorktreesWithoutRequestInSidebar: false,
    });
    expect(await events.next()).toMatchObject({
      value: { actionCenterSettingsChanged: saved },
    });
    await service.saveSettings({
      ...input,
      confirmClearAllNotifications: null,
      includeCheckedOutBranches: null,
      showDirtyWorktreesInSidebar: null,
      showWorktreesWithoutRequestInActionCenter: null,
    });
    expect(await service.settings()).toMatchObject({
      confirmClearAllNotifications: false,
      showIntegrationCountsInSidebar: false,
      showAllPipelines: true,
      includeCheckedOutBranches: true,
      showWorktreeCountsInSidebar: false,
      showDirtyWorktreesInActionCenter: true,
      showDirtyWorktreesInSidebar: false,
      showWorktreesWithoutRequestInActionCenter: true,
      showWorktreesWithoutRequestInSidebar: false,
    });
  } finally {
    await events.return?.();
  }
});

test("saves each pipeline scope combination independently of counter visibility", async () => {
  const service = new ActionCenterService();
  for (const showAllPipelines of [true, false]) {
    for (const includeCheckedOutBranches of [true, false]) {
      const input = {
        maximumRequestAgeDays: 15,
        showMyRequestsInSidebar: false,
        showReviewRequestsInSidebar: true,
        showIntegrationCountsInSidebar: !includeCheckedOutBranches,
        showAllPipelines,
        includeCheckedOutBranches,
      };
      await service.saveSettings(input);
      expect(await new ActionCenterService().settings()).toMatchObject(input);
    }
  }
});

test("new installations default to counters on and worktree cards off", async () => {
  await prisma.actionCenterSettings.deleteMany();
  expect(await new ActionCenterService().settings()).toMatchObject({
    confirmClearAllNotifications: true,
    showIntegrationCountsInSidebar: true,
    showAllPipelines: false,
    includeCheckedOutBranches: false,
    showWorktreeCountsInSidebar: true,
    showDirtyWorktreesInActionCenter: false,
    showDirtyWorktreesInSidebar: true,
    showWorktreesWithoutRequestInActionCenter: false,
    showWorktreesWithoutRequestInSidebar: true,
  });
});
