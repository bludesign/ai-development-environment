// @vitest-environment node
import { readFile } from "node:fs/promises";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { PrismaClient } from "@/generated/prisma/client";
import type { GitHubService } from "@/services/github";
import type { GitHubPullRequestObservation } from "@/services/github/types";
import type { GitLabService } from "@/services/gitlab";
import type { PollingService } from "@/services/polling";
import type { NotificationsService } from "@/services/notifications";
import type { WorktreesService } from "@/services/worktrees";
import {
  agentEventBus,
  ACTION_CENTER_CHANGED_TOPIC,
  GITHUB_PIPELINE_STATUS_CHANGED_TOPIC,
  GITHUB_PULL_REQUEST_OBSERVED_TOPIC,
  INTEGRATION_CONFIGURATION_CHANGED_TOPIC,
} from "@/services/agent-control";
import { AsyncEventBus } from "@/services/agent-control/event-bus";
import {
  ActionCenterRequests,
  actionCenterMergeReady,
} from "./action-center-requests";

const { getPrismaClient } = vi.hoisted(() => ({ getPrismaClient: vi.fn() }));
vi.mock("@/data/prisma-client", () => ({ getPrismaClient }));

const now = new Date().toISOString();
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

const request = (id: string, extra = {}) => ({
  id,
  number: 42,
  title: id,
  state: "OPEN",
  repositoryGithubId: "repo",
  repositoryNameWithOwner: "acme/app",
  headRefName: "feature",
  headRefOid: "sha",
  url: "https://github.com/acme/app/pull/42",
  isDraft: false,
  pipelineStatus: "SUCCESS",
  pipelines: [],
  reviewDecision: "APPROVED",
  createdAt: now,
  updatedAt: now,
  worktreeId: null,
  ...extra,
});

const mergeRequest = {
  id: "7",
  iid: 7,
  projectId: "2",
  title: "MR",
  state: "OPENED",
  sha: "sha",
  sourceBranch: "feature",
  webUrl: "https://gitlab.example/x/y/-/merge_requests/7",
  createdAt: now,
  updatedAt: now,
  approvalState: "REVIEW_REQUIRED",
};

function observation(
  headSha = "new",
  fetchedAt = 200,
): GitHubPullRequestObservation {
  return {
    id: "mine",
    state: "OPEN",
    isDraft: false,
    reviewDecision: "NONE",
    fetchedAt,
    updatedAt: now,
    snapshot: {
      repositoryGithubId: "repo",
      repositoryNameWithOwner: "acme/app",
      repositoryUrl: "https://github.com/acme/app",
      headSha,
      revision: 1,
      pipelineStatus: "PENDING",
      pipelines: [],
      updatedAt: now,
    },
  };
}

describe("Action Center request discovery", () => {
  let prisma: PrismaClient;
  let github: ReturnType<typeof githubStub>;
  let gitlab: ReturnType<typeof gitlabStub>;
  function githubStub() {
    const singleState = vi.fn().mockResolvedValue({
      headMatches: true,
      viewerHasApproved: false,
      canMerge: true,
      mergeBlockedReason: null,
    });
    return {
      pipelineStatus: { snapshot: vi.fn().mockResolvedValue(null) },
      actionCenterRequestStates: vi.fn(
        async (prs: Array<{ id: string }>) =>
          new Map(
            await Promise.all(
              prs.map(async (pr) => [pr.id, await singleState()] as const),
            ),
          ),
      ),
      actionCenterIdentity: vi.fn().mockResolvedValue("alice"),
      pullRequests: vi.fn().mockImplementation(
        async (
          scope: string,
          _repository: string | null = null,
          _options: {
            createdAfter?: string | null;
            reviewedByViewer?: boolean;
          } = {},
        ) => ({
          items: scope === "MINE" ? [request("mine")] : [request("review")],
          hasNextPage: false,
          endCursor: null,
        }),
      ),
      actionCenterRequestState: singleState,
    };
  }
  function gitlabStub() {
    return {
      getSettings: vi.fn().mockResolvedValue({
        configured: true,
        baseUrl: "https://gitlab.example",
        viewer: { id: "1" },
      }),
      mergeRequests: vi.fn().mockResolvedValue({ items: [], nextPage: null }),
      mergeReadiness: vi.fn().mockResolvedValue({
        mr: { state: "OPENED", sha: "sha", detailedMergeStatus: "mergeable" },
        canMerge: true,
      }),
      actionCenterApproval: vi.fn().mockResolvedValue(false),
    };
  }
  const polling = {
    register: vi.fn(),
    schedule: vi.fn(),
    run: (_id: string, fn: () => Promise<boolean>) => fn(),
  } as unknown as PollingService;
  const service = (
    notifications?: NotificationsService,
    worktrees?: Pick<WorktreesService, "verifyWorktreesWithoutRequest">,
  ) =>
    new ActionCenterRequests(
      github as unknown as GitHubService,
      gitlab as unknown as GitLabService,
      polling,
      notifications,
      worktrees,
    );
  beforeEach(async () => {
    prisma = new PrismaClient({
      adapter: new PrismaBetterSqlite3({ url: ":memory:" }),
    });
    for (const path of [
      "prisma/migrations/20261027010000_action_center_requests/migration.sql",
      "prisma/migrations/20261030120000_action_center_sidebar_preferences/migration.sql",
      "prisma/migrations/20261212120000_action_center_dirty_worktrees/migration.sql",
      "prisma/migrations/20261217190000_action_center_worktrees_without_request/migration.sql",
      "prisma/migrations/20261221180000_pipeline_scope_settings/migration.sql",
    ]) {
      const migration = await readFile(path, "utf8");
      for (const sql of migration.split(";").filter((sql) => sql.trim()))
        await prisma.$executeRawUnsafe(sql);
    }
    await prisma.$executeRawUnsafe(
      'ALTER TABLE "ActionCenterSettings" ADD COLUMN "hideUnapprovedRequestsInSidebar" BOOLEAN NOT NULL DEFAULT true',
    );
    await prisma.$executeRawUnsafe(
      'ALTER TABLE "ActionCenterSettings" ADD COLUMN "hideRunningPipelineRequestsInSidebar" BOOLEAN NOT NULL DEFAULT true',
    );
    getPrismaClient.mockResolvedValue(prisma);
    github = githubStub();
    gitlab = gitlabStub();
  });
  afterEach(async () => {
    if (vi.isFakeTimers()) vi.clearAllTimers();
    vi.restoreAllMocks();
    vi.useRealTimers();
    await prisma.$disconnect();
  });

  test("keeps the source repository of a forked pull request in the queue", async () => {
    github.pullRequests.mockResolvedValue({
      items: [request("fork", { sourceOrigin: "github.com/fork/app" })],
      hasNextPage: false,
      endCursor: null,
    });
    await service().refresh(["GITHUB"]);
    const row = await prisma.actionCenterRequest.findFirstOrThrow();
    expect(JSON.parse(row.payloadJson).request.sourceOrigin).toBe(
      "github.com/fork/app",
    );
  });

  test("forces discovery and provider readiness reads when explicitly requested", async () => {
    const index = service();
    await index.refresh(undefined, true);
    expect(
      github.pullRequests.mock.calls.every(
        (call) => (call[2] as { force?: boolean }).force,
      ),
    ).toBe(true);
    expect(
      (
        github.actionCenterRequestStates.mock.calls[0] as unknown as [
          unknown,
          string,
          boolean,
        ]
      )[2],
    ).toBe(true);
    expect(gitlab.mergeRequests).toHaveBeenCalledWith(
      expect.objectContaining({ force: true }),
    );
  });

  test("verifies branches only while enabled and clears results on a failed lookup or disconnected account", async () => {
    const checkout = {
      id: "wt",
      branch: "feature",
      canonicalOrigin: "github.com/acme/demo",
    };
    const verifyWorktreesWithoutRequest = vi.fn().mockResolvedValue([checkout]);
    const index = service(undefined, { verifyWorktreesWithoutRequest });
    await index.refresh();
    expect(verifyWorktreesWithoutRequest).not.toHaveBeenCalled();
    await prisma.actionCenterSettings.upsert({
      where: { id: "default" },
      create: {
        id: "default",
        showWorktreesWithoutRequestInActionCenter: true,
      },
      update: { showWorktreesWithoutRequestInActionCenter: true },
    });
    await index.refresh(["GITHUB"], true);
    expect(verifyWorktreesWithoutRequest).toHaveBeenCalledWith(
      "GITHUB",
      true,
      expect.any(Function),
    );
    expect(index.worktreesWithoutRequest()).toEqual([checkout]);
    verifyWorktreesWithoutRequest.mockRejectedValueOnce(
      new Error("Unavailable"),
    );
    await index.refresh(["GITHUB"]);
    expect(index.worktreesWithoutRequest()).toEqual([]);
    await index.refresh(["GITHUB"]);
    expect(index.worktreesWithoutRequest()).toEqual([checkout]);
    github.actionCenterIdentity.mockResolvedValue(null);
    await index.refresh(["GITHUB"]);
    expect(index.worktreesWithoutRequest()).toEqual([]);
    expect(verifyWorktreesWithoutRequest).toHaveBeenCalledTimes(3);
  });

  test("discards GitLab verification if the connection changes mid-lookup", async () => {
    await prisma.actionCenterSettings.upsert({
      where: { id: "default" },
      create: {
        id: "default",
        showWorktreesWithoutRequestInActionCenter: true,
      },
      update: { showWorktreesWithoutRequestInActionCenter: true },
    });
    const started = deferred<void>();
    const released = deferred<void>();
    const verifyWorktreesWithoutRequest = vi.fn(async () => {
      started.resolve();
      await released.promise;
      return [
        {
          id: "wt",
          branch: "feature",
          canonicalOrigin: "gitlab.example/acme/demo",
        },
      ];
    });
    const index = service(undefined, { verifyWorktreesWithoutRequest });
    const scan = index.refresh(["GITLAB"]);
    await started.promise;
    index.invalidateAccount("GITLAB");
    released.resolve();
    await scan;
    expect(verifyWorktreesWithoutRequest).toHaveBeenCalledWith(
      "GITLAB",
      false,
      expect.any(Function),
    );
    expect(index.worktreesWithoutRequest()).toEqual([]);
  });

  test("notifies only observed approval transitions and deduplicates repeated scans", async () => {
    const notifications = {
      recordInTransaction: vi.fn().mockResolvedValue(null),
      created: vi.fn(),
    };
    const index = service(notifications as unknown as NotificationsService);
    github.pullRequests.mockImplementation(async (scope) => ({
      items:
        scope === "MINE"
          ? [request("mine", { reviewDecision: "REVIEW_REQUIRED" })]
          : [],
      hasNextPage: false,
      endCursor: null,
    }));
    await index.refresh(["GITHUB"]);
    expect(notifications.recordInTransaction).not.toHaveBeenCalled();
    github.pullRequests.mockImplementation(async (scope) => ({
      items:
        scope === "MINE"
          ? [request("mine", { reviewDecision: "UNKNOWN" })]
          : [],
      hasNextPage: false,
      endCursor: null,
    }));
    await index.refresh(["GITHUB"]);

    github.pullRequests.mockImplementation(async (scope) => ({
      items: scope === "MINE" ? [request("mine")] : [],
      hasNextPage: false,
      endCursor: null,
    }));
    await index.refresh(["GITHUB"]);
    await index.refresh(["GITHUB"]);
    expect(notifications.recordInTransaction).toHaveBeenCalledOnce();
    expect(notifications.recordInTransaction.mock.calls[0][1]).toMatchObject({
      typeKey: "GITHUB_PULL_REQUEST_APPROVED",
      resourceId: "mine",
    });
  });

  test("keeps GitHub search cutoffs stable while enforcing the exact age boundary locally", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-29T12:00:00Z"));
    github.pullRequests.mockResolvedValue({
      items: [
        request("old", { createdAt: "2026-09-29T11:59:59Z" }),
        request("included", { createdAt: "2026-09-29T12:00:00Z" }),
      ],
      hasNextPage: false,
      endCursor: null,
    });
    const index = service();
    await index.refresh(["GITHUB"]);
    expect(
      (await prisma.actionCenterRequest.findMany()).map(
        (row) => JSON.parse(row.payloadJson).id,
      ),
    ).toEqual(["included"]);
    expect(github.actionCenterRequestStates).toHaveBeenCalledOnce();
    expect(github.actionCenterRequestStates.mock.calls[0][0]).toHaveLength(1);
    const firstCutoff = github.pullRequests.mock.calls[0][2].createdAfter;
    vi.setSystemTime(new Date("2026-10-29T12:01:00Z"));
    await index.refresh(["GITHUB"]);
    expect(github.pullRequests.mock.calls.at(-1)![2].createdAfter).toBe(
      firstCutoff,
    );
    expect(firstCutoff).toBe("2026-09-29T00:00:00.000Z");
    expect(await prisma.actionCenterRequest.count()).toBe(0);
    expect(gitlab.getSettings).not.toHaveBeenCalled();
  });

  describe("GitHub head and check freshness", () => {
    const ready = {
      headMatches: true,
      viewerHasApproved: false,
      canMerge: true,
      mergeBlockedReason: null,
      fetchedAt: 100,
    };
    const read = async () => {
      const row = await prisma.actionCenterRequest.findFirstOrThrow();
      return { reason: row.reason, ...JSON.parse(row.payloadJson) };
    };
    const discoverMine = (extra: object) =>
      github.pullRequests.mockImplementation(async (scope) => ({
        items: scope === "MINE" ? [request("mine", extra)] : [],
        hasNextPage: false,
        endCursor: null,
      }));
    const setup = async () => {
      discoverMine({
        headFetchedAt: 100,
        pipelineRevision: 12,
        reviewDecision: "NONE",
        pipelines: [{ url: "https://github.com/acme/app/actions/runs/1" }],
      });
      github.actionCenterRequestState.mockResolvedValue(ready);
      const index = service();
      await index.refresh(["GITHUB"]);
      expect(await read()).toMatchObject({ reason: "READY_TO_MERGE" });
      const updates = index as unknown as {
        applyGitHubObservation(
          event: GitHubPullRequestObservation,
        ): Promise<void>;
        applyGitHubPipeline(event: unknown): Promise<void>;
      };
      const pipeline = (
        headSha: string,
        revision: number,
        pipelineStatus: string,
      ) =>
        updates.applyGitHubPipeline({
          githubPipelineStatusChanged: {
            snapshot: {
              ...observation(headSha).snapshot,
              revision,
              pipelineStatus,
            },
          },
        });
      return { index, updates, pipeline };
    };

    test("invalidates the old head before the targeted GitHub lookup, even if cached discovery still reports success", async () => {
      const { index, pipeline } = await setup();
      const events = new AsyncEventBus();
      vi.spyOn(agentEventBus, "iterate").mockImplementation((topic) =>
        events.iterate(topic),
      );
      const publish = vi.spyOn(agentEventBus, "publish");
      vi.useFakeTimers();
      index.start();
      const lookup = deferred<typeof ready>();
      const started = deferred<void>();
      github.actionCenterRequestState.mockImplementationOnce(() => {
        started.resolve();
        return lookup.promise;
      });
      github.pullRequests.mockClear();
      events.publish(GITHUB_PULL_REQUEST_OBSERVED_TOPIC, observation());
      await started.promise;
      expect(github.pullRequests).not.toHaveBeenCalled();
      expect(github.actionCenterRequestStates).toHaveBeenLastCalledWith(
        [{ id: "mine", headRefOid: "new" }],
        "alice",
        true,
      );
      expect(publish).toHaveBeenCalledWith(ACTION_CENTER_CHANGED_TOPIC, {
        actionCenterChanged: true,
      });
      const pending = {
        reason: "ACTIVE",
        pipelineRevision: 1,
        request: {
          headSha: "new",
          pipelineStatus: "PENDING",
          canMerge: false,
          pipelineUrl: null,
        },
      };
      expect(await read()).toMatchObject(pending);
      await index.refresh(["GITHUB"]);
      await pipeline("sha", 13, "SUCCESS");
      expect(await read()).toMatchObject(pending);
      lookup.resolve({ ...ready, fetchedAt: 220 });
      await vi.waitFor(async () =>
        expect((await read()).stateFetchedAt).toBe(220),
      );
      expect(await read()).toMatchObject(pending);
      await pipeline("new", 2, "SUCCESS");
      expect(await read()).toMatchObject({
        reason: "READY_TO_MERGE",
        request: { headSha: "new", canMerge: true },
      });
    });

    test("rejects unlinked check events, another repository, and delayed observations from an older head", async () => {
      const { updates, pipeline } = await setup();
      await pipeline("unpushed-local-commit", 30, "PENDING");
      const other = observation();
      other.snapshot.repositoryGithubId = "other";
      await updates.applyGitHubObservation(other);
      await updates.applyGitHubObservation({ ...observation(), id: "unknown" });
      await updates.applyGitHubObservation(observation("older", 50));
      await updates.applyGitHubObservation({
        ...observation("older", 300),
        updatedAt: "2020-01-01T00:00:00Z",
      });
      expect(await read()).toMatchObject({
        reason: "READY_TO_MERGE",
        request: { headSha: "sha" },
      });
      expect(github.actionCenterRequestStates).toHaveBeenCalledOnce();
    });

    test("discards a delayed readiness response after reconnecting the same login", async () => {
      const { index, updates } = await setup();
      const started = deferred<void>();
      const lookup = deferred<typeof ready & { approvalStatus: string }>();
      github.actionCenterRequestState.mockImplementationOnce(() => {
        started.resolve();
        return lookup.promise;
      });
      const event = observation();
      event.snapshot.pipelineStatus = "SUCCESS";
      const update = updates.applyGitHubObservation(event);
      await started.promise;

      index.invalidateAccount("GITHUB");
      discoverMine({
        headRefOid: "new",
        headFetchedAt: 300,
        pipelineRevision: 1,
      });
      github.actionCenterRequestState.mockResolvedValue({
        ...ready,
        canMerge: false,
        approvalStatus: "CHANGES_REQUESTED",
        fetchedAt: 310,
      });
      await index.refresh(["GITHUB"]);
      expect(index.currentAccountKey("GITHUB")).toBe("alice");
      lookup.resolve({ ...ready, approvalStatus: "APPROVED", fetchedAt: 400 });
      await update;
      expect(await read()).toMatchObject({
        stateFetchedAt: 310,
        request: { canMerge: false, approvalStatus: "CHANGES_REQUESTED" },
      });
    });

    test("keeps a confirmed return to the original SHA when an intermediate head arrives late", async () => {
      const { updates } = await setup();
      const latest = observation("sha", 300);
      latest.snapshot.revision = 12;
      latest.snapshot.pipelineStatus = "SUCCESS";
      await updates.applyGitHubObservation(latest);
      await updates.applyGitHubObservation(observation("intermediate", 200));
      expect(await read()).toMatchObject({
        headFetchedAt: 300,
        reason: "READY_TO_MERGE",
        request: { headSha: "sha" },
      });
      expect(github.actionCenterRequestStates).toHaveBeenCalledOnce();
    });

    test.each(["forced scan", "pipeline event"])(
      "accepts a revision reset during a %s and rejects older events from the new snapshot",
      async (source) => {
        const { index, pipeline } = await setup();
        const snapshot = {
          ...observation("sha").snapshot,
          revision: 2,
          pipelineStatus: "FAILURE",
        };
        github.pipelineStatus.snapshot.mockResolvedValue(snapshot);
        if (source === "forced scan") {
          discoverMine({
            headFetchedAt: 200,
            pipelineRevision: snapshot.revision,
            pipelineStatus: snapshot.pipelineStatus,
          });
          await index.refresh(["GITHUB"], true);
        } else {
          await pipeline("sha", snapshot.revision, snapshot.pipelineStatus);
        }
        const failure = {
          pipelineRevision: 2,
          reason: "FAILED",
          request: { pipelineStatus: "FAILURE", canMerge: false },
        };
        expect(await read()).toMatchObject(failure);
        await pipeline("sha", 1, "SUCCESS");
        expect(await read()).toMatchObject(failure);
      },
    );

    test.each([false, true])(
      "uses a new review request with the most recent viewer approval (approved: %s)",
      async (approved) => {
        const index = service();
        let requested = false;
        github.pullRequests.mockImplementation(async (scope, _, options) => ({
          items:
            scope === "REVIEW_REQUESTED" &&
            (options.reviewedByViewer || requested)
              ? [request("review", { headFetchedAt: requested ? 300 : 100 })]
              : [],
          hasNextPage: false,
          endCursor: null,
        }));
        github.actionCenterRequestState.mockResolvedValueOnce({
          ...ready,
          canMerge: approved,
          viewerHasApproved: approved,
          viewerReviewState: approved ? "APPROVED" : "CHANGES_REQUESTED",
          approvalStatus: approved ? "APPROVED" : "CHANGES_REQUESTED",
          fetchedAt: 200,
        });
        await index.refresh(["GITHUB"]);
        expect((await read()).request.requiresMyApproval).toBe(false);

        requested = true;
        github.actionCenterRequestState.mockResolvedValue(ready);
        await index.refresh(["GITHUB"]);
        expect(await read()).toMatchObject({
          stateFetchedAt: 200,
          request: { isMine: false, requiresMyApproval: !approved },
        });
      },
    );

    test.each([13, 14])(
      "retains failure details at revision %i when only cached readiness reports a head mismatch",
      async (revision) => {
        const { index } = await setup();
        const discover = (pipelineRevision: number) =>
          discoverMine({
            headFetchedAt: 150,
            pipelineRevision,
            pipelineStatus: "FAILURE",
            pipelines: [
              { id: `check-${pipelineRevision}`, status: "FAILURE", url: null },
            ],
          });
        discover(13);
        github.actionCenterRequestState.mockResolvedValueOnce({
          ...ready,
          fetchedAt: 200,
        });
        await index.refresh(["GITHUB"]);
        expect((await read()).request.failingPipelines).toHaveLength(1);

        discover(revision);
        github.actionCenterRequestState.mockResolvedValueOnce({
          ...ready,
          headMatches: false,
          canMerge: false,
        });
        await index.refresh(["GITHUB"]);
        expect(await read()).toMatchObject({
          pipelineRevision: revision,
          request: {
            headMatches: true,
            failingPipelines: [{ id: `check-${revision}`, headSha: "sha" }],
          },
        });
      },
    );

    test("keeps the most recent revision during a rerun and an overlapping scan of the same commit", async () => {
      const { index, pipeline } = await setup();
      const started = deferred<void>();
      const scan = deferred<typeof ready>();
      github.actionCenterRequestState.mockImplementationOnce(() => {
        started.resolve();
        return scan.promise;
      });
      const refresh = index.refresh(["GITHUB"]);
      await started.promise;
      await pipeline("sha", 14, "PENDING");
      await pipeline("sha", 13, "SUCCESS");
      scan.resolve(ready);
      await refresh;
      expect(await read()).toMatchObject({
        pipelineRevision: 14,
        reason: "ACTIVE",
        request: { pipelineStatus: "PENDING", canMerge: false },
      });
    });

    test.each(["sha", "new"])(
      "replays a pending observation for %s that arrives during initial discovery",
      async (headSha) => {
        const index = service();
        const started = deferred<void>();
        const scan = deferred<typeof ready>();
        github.pullRequests.mockResolvedValue({
          items: [request("mine", { headFetchedAt: 100, pipelineRevision: 0 })],
          hasNextPage: false,
          endCursor: null,
        });
        github.actionCenterRequestState.mockImplementationOnce(() => {
          started.resolve();
          return scan.promise;
        });
        const refresh = index.refresh(["GITHUB"]);
        await started.promise;
        const update = (
          index as unknown as {
            applyGitHubObservation(
              event: GitHubPullRequestObservation,
            ): Promise<void>;
          }
        ).applyGitHubObservation(observation(headSha));
        scan.resolve(ready);
        await Promise.all([refresh, update]);
        expect(await read()).toMatchObject({
          request: { headSha, pipelineStatus: "PENDING", canMerge: false },
        });
        expect(github.actionCenterRequestStates).toHaveBeenCalledTimes(
          headSha === "sha" ? 1 : 2,
        );
      },
    );

    test("keeps an unverified head blocked on a provider error until fresh discovery confirms it", async () => {
      const { index, updates } = await setup();
      const event = observation();
      event.snapshot.pipelineStatus = "SUCCESS";
      github.actionCenterRequestState.mockRejectedValueOnce(
        new Error("offline"),
      );
      await expect(updates.applyGitHubObservation(event)).rejects.toThrow(
        "offline",
      );
      await index.refresh(["GITHUB"]);
      expect(await read()).toMatchObject({
        reason: "ACTIVE",
        request: { headSha: "new", pipelineStatus: "SUCCESS", canMerge: false },
      });
      github.pullRequests.mockResolvedValue({
        items: [
          request("mine", {
            headRefOid: "new",
            headFetchedAt: 300,
            pipelineRevision: 1,
          }),
        ],
        hasNextPage: false,
        endCursor: null,
      });
      github.actionCenterRequestState.mockResolvedValue({
        ...ready,
        fetchedAt: 310,
        viewerHasApproved: true,
      });
      await index.refresh(["GITHUB"]);
      expect(await read()).toMatchObject({
        reason: "READY_TO_MERGE",
        request: { headSha: "new", canMerge: true },
      });
    });

    test("uses checks recorded before the switch and only restores readiness after GitHub clears the blocker", async () => {
      const { updates, pipeline } = await setup();
      const event = observation();
      github.pipelineStatus.snapshot.mockResolvedValueOnce({
        ...event.snapshot,
        revision: 2,
      });
      event.snapshot.pipelineStatus = "SUCCESS";
      github.actionCenterRequestState.mockResolvedValueOnce({
        ...ready,
        canMerge: false,
        fetchedAt: 210,
      });
      await updates.applyGitHubObservation(event);
      expect(await read()).toMatchObject({
        pipelineRevision: 2,
        request: { canMerge: false, pipelineStatus: "PENDING" },
      });
      github.actionCenterRequestState.mockResolvedValueOnce({
        ...ready,
        fetchedAt: 250,
      });
      await pipeline("new", 3, "SUCCESS");
      expect(await read()).toMatchObject({
        reason: "READY_TO_MERGE",
        stateFetchedAt: 250,
      });
    });
  });

  test("applies pipeline observations locally without scanning either provider", async () => {
    const failed = {
      id: "check-2",
      status: "TIMED_OUT",
      workflowRunId: "123",
      url: "https://github.com/acme/app/actions/runs/123",
    };
    github.pullRequests.mockImplementation(async (scope) => ({
      items: [
        request(scope, {
          pipelineStatus: "FAILURE",
          pipelines: [{ id: "check-1", status: "SUCCESS" }, failed],
        }),
      ],
      hasNextPage: false,
      endCursor: null,
    }));
    const index = service();
    await index.refresh();
    const initial = await prisma.actionCenterRequest.findFirstOrThrow();
    expect(JSON.parse(initial.payloadJson).request.failingPipelines).toEqual([
      {
        ...failed,
        provider: "GITHUB",
        repositoryGithubId: "repo",
        headSha: "sha",
      },
    ]);
    github.pullRequests.mockClear();
    github.actionCenterRequestStates.mockClear();
    gitlab.mergeRequests.mockClear();
    await (
      index as unknown as { applyGitHubPipeline(event: unknown): Promise<void> }
    ).applyGitHubPipeline({
      githubPipelineStatusChanged: {
        snapshot: {
          repositoryGithubId: "repo",
          headSha: "sha",
          pipelineStatus: "PENDING",
          pipelines: [],
        },
      },
    });
    const rows = await prisma.actionCenterRequest.findMany();
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(JSON.parse(row.payloadJson).request).toMatchObject({
        pipelineStatus: "PENDING",
        failingPipelines: [],
        canMerge: false,
      });
    }
    expect(github.pullRequests).not.toHaveBeenCalled();
    expect(github.actionCenterRequestStates).not.toHaveBeenCalled();
    expect(gitlab.mergeRequests).not.toHaveBeenCalled();
  });

  test.each(["discovery", "review webhook"])(
    "disables stale GitHub failures detected during %s until discovery catches up",
    async (stage) => {
      const index = service();
      const updates = index as unknown as {
        applyGitHubRequest(event: unknown): Promise<void>;
        applyGitHubPipeline(event: unknown): Promise<void>;
      };
      const pipeline = { id: "check", status: "FAILURE", url: null };
      const pr = request("mine", {
        pipelineStatus: "FAILURE",
        worktreeId: "worktree-1",
        pipelines: [pipeline],
      });
      github.pullRequests.mockResolvedValue({
        items: [pr],
        hasNextPage: false,
        endCursor: null,
      });
      if (stage === "review webhook") await index.refresh(["GITHUB"]);
      github.actionCenterRequestState.mockResolvedValueOnce({
        headMatches: false,
        viewerHasApproved: false,
        canMerge: false,
        mergeBlockedReason: null,
      });
      if (stage === "discovery") await index.refresh(["GITHUB"]);
      else
        await updates.applyGitHubRequest({
          repositoryName: pr.repositoryNameWithOwner,
          number: pr.number,
          action: "submitted",
          event: "pull_request_review",
        });
      await updates.applyGitHubPipeline({
        githubPipelineStatusChanged: {
          snapshot: {
            repositoryGithubId: pr.repositoryGithubId,
            headSha: pr.headRefOid,
            pipelineStatus: "FAILURE",
            pipelines: [pipeline],
          },
        },
      });
      const readRequest = async () =>
        JSON.parse(
          (await prisma.actionCenterRequest.findFirstOrThrow()).payloadJson,
        ).request;
      expect(await readRequest()).toMatchObject({
        headMatches: false,
        failingPipelines: [],
      });
      pr.headRefOid = "new-head";
      await index.refresh(["GITHUB"]);
      expect(await readRequest()).toMatchObject({
        headMatches: true,
        failingPipelines: [{ headSha: "new-head" }],
      });
    },
  );

  test("moves a GitHub request with optional approval from failed CI to ready when CI recovers", async () => {
    github.pullRequests.mockImplementation(async (scope) => ({
      items:
        scope === "MINE"
          ? [
              request("mine", {
                reviewDecision: "NONE",
                pipelineStatus: "PENDING",
              }),
            ]
          : [],
      hasNextPage: false,
      endCursor: null,
    }));
    const index = service();
    await index.refresh(["GITHUB"]);
    const updates = index as unknown as {
      applyGitHubPipeline(event: unknown): Promise<void>;
    };
    for (const [pipelineStatus, reason, canMerge] of [
      ["FAILURE", "FAILED", false],
      ["SUCCESS", "READY_TO_MERGE", true],
    ] as const) {
      await updates.applyGitHubPipeline({
        githubPipelineStatusChanged: {
          snapshot: {
            repositoryGithubId: "repo",
            headSha: "sha",
            pipelineStatus,
            pipelines: [{ id: "check", status: pipelineStatus, url: null }],
          },
        },
      });
      const row = await prisma.actionCenterRequest.findFirstOrThrow();
      expect(row.reason).toBe(reason);
      expect(JSON.parse(row.payloadJson).request).toMatchObject({
        approvalStatus: "NONE",
        pipelineStatus,
        failingPipelines:
          pipelineStatus === "FAILURE"
            ? [
                {
                  id: "check",
                  provider: "GITHUB",
                  status: "FAILURE",
                  headSha: "sha",
                  repositoryGithubId: "repo",
                },
              ]
            : [],
        canMerge,
      });
    }
  });

  test.each([
    { initial: "SUCCESS", observed: "PENDING", canMerge: false },
    { initial: "SUCCESS", observed: "FAILURE", canMerge: false },
    { initial: "PENDING", observed: "SUCCESS", canMerge: true },
  ])(
    "preserves a concurrent $observed pipeline observation when a review refresh completes",
    async ({ initial, observed, canMerge }) => {
      const notifications = {
        recordInTransaction: vi.fn().mockResolvedValue(null),
        created: vi.fn(),
      };
      const index = service(notifications as unknown as NotificationsService);
      github.pullRequests.mockImplementation(async (scope) => ({
        items:
          scope === "MINE"
            ? [
                request("mine", {
                  reviewDecision: "REVIEW_REQUIRED",
                  pipelineStatus: initial,
                }),
              ]
            : [],
        hasNextPage: false,
        endCursor: null,
      }));
      await index.refresh(["GITHUB"]);
      const started = deferred<void>();
      const states =
        deferred<
          Awaited<ReturnType<GitHubService["actionCenterRequestStates"]>>
        >();
      github.actionCenterRequestStates.mockImplementationOnce(() => {
        started.resolve();
        return states.promise;
      });
      const updates = index as unknown as {
        applyGitHubRequest(event: unknown): Promise<void>;
        applyGitHubPipeline(event: unknown): Promise<void>;
      };
      const reviewEvent = {
        repositoryName: "acme/app",
        number: 42,
        action: "submitted",
        event: "pull_request_review",
      };
      const refresh = updates.applyGitHubRequest(reviewEvent);
      await started.promise;
      const pipelineUrl = "https://github.com/acme/app/actions/runs/123";
      await updates.applyGitHubPipeline({
        githubPipelineStatusChanged: {
          snapshot: {
            repositoryGithubId: "repo",
            headSha: "sha",
            pipelineStatus: observed,
            pipelines: [{ url: pipelineUrl }],
          },
        },
      });
      const approved = new Map([
        [
          "mine",
          {
            headMatches: true,
            approvalStatus: "APPROVED",
            viewerHasApproved: true,
            viewerReviewState: "APPROVED",
            canMerge: true,
            mergeBlockedReason: null,
          },
        ],
      ]);
      states.resolve(approved);
      await refresh;
      const row = await prisma.actionCenterRequest.findFirstOrThrow();
      expect(JSON.parse(row.payloadJson).request).toMatchObject({
        approvalStatus: "APPROVED",
        requiresMyApproval: false,
        pipelineStatus: observed,
        pipelineUrl,
        canMerge,
      });
      expect(row.reason).toBe(
        observed === "FAILURE"
          ? "FAILED"
          : canMerge
            ? "READY_TO_MERGE"
            : "ACTIVE",
      );
      expect(notifications.recordInTransaction).toHaveBeenCalledOnce();
      expect(notifications.recordInTransaction.mock.calls[0][1]).toMatchObject({
        typeKey: "GITHUB_PULL_REQUEST_APPROVED",
        resourceId: "mine",
      });

      github.actionCenterRequestStates.mockResolvedValueOnce(approved);
      await updates.applyGitHubRequest(reviewEvent);
      expect(notifications.recordInTransaction).toHaveBeenCalledOnce();
    },
  );

  test("closes known GitHub requests locally and fences stale discovery results", async () => {
    const index = service();
    await index.refresh(["GITHUB"]);
    await (
      index as unknown as { applyGitHubRequest(event: unknown): Promise<void> }
    ).applyGitHubRequest({
      repositoryName: "acme/app",
      number: 42,
      action: "closed",
      event: "pull_request",
      updatedAt: new Date(Date.now() + 1000).toISOString(),
    });
    expect(await prisma.actionCenterRequest.count()).toBe(0);
    await index.refresh(["GITHUB"]);
    expect(await prisma.actionCenterRequest.count()).toBe(0);
  });

  test("exposes account keys only after initial reconciliation", async () => {
    const index = service();
    expect(index.currentAccountKey("GITHUB")).toBeUndefined();
    expect(index.currentAccountKey("GITLAB")).toBeUndefined();

    await index.refresh();

    expect(index.currentAccountKey("GITHUB")).toBe("alice");
    expect(index.currentAccountKey("GITLAB")).toBe("https://gitlab.example:1");
  });

  test("preserves a reconciled account when identity refresh fails", async () => {
    const index = service();
    await index.refresh();
    github.actionCenterIdentity.mockRejectedValueOnce(
      new Error("GitHub offline"),
    );
    gitlab.getSettings.mockRejectedValueOnce(new Error("GitLab offline"));

    await index.refresh();

    expect(index.currentAccountKey("GITHUB")).toBe("alice");
    expect(index.currentAccountKey("GITLAB")).toBe("https://gitlab.example:1");
    expect(index.getWarnings().join()).toContain("GitHub offline");
    expect(index.getWarnings().join()).toContain("GitLab offline");
  });

  test.each(["GITHUB", "GITLAB"] as const)(
    "retains %s requests during a Vault failure, updates the other provider and clears the warning on recovery",
    async (provider) => {
      const index = service();
      github.pullRequests.mockResolvedValue({
        items: [request("pr")],
        hasNextPage: false,
        endCursor: null,
      });
      gitlab.mergeRequests.mockResolvedValue({
        items: [mergeRequest],
        nextPage: null,
      });
      const approvals = () =>
        prisma.actionCenterRequest.findMany({
          orderBy: { provider: "asc" },
          select: { accountKey: true, requiresMyApproval: true },
        });
      const githubRow = { accountKey: "alice", requiresMyApproval: true };
      const gitlabRow = {
        accountKey: "https://gitlab.example:1",
        requiresMyApproval: true,
      };
      await index.refresh();
      expect(await approvals()).toEqual([githubRow, gitlabRow]);

      github.actionCenterRequestState.mockResolvedValue({
        viewerHasApproved: true,
        canMerge: true,
        mergeBlockedReason: null,
      });
      gitlab.actionCenterApproval.mockResolvedValue(true);
      const failure = new Error(
        "Vault credential read failed (TIMEOUT, 2 attempts, 12000 ms)",
      );
      if (provider === "GITHUB")
        github.pullRequests.mockRejectedValueOnce(failure);
      else gitlab.getSettings.mockRejectedValueOnce(failure);

      await index.refresh();
      expect(index.getWarnings()).toEqual([
        provider === "GITHUB"
          ? `GITHUB: ${failure.message}`
          : `GITLAB: ${failure}`,
      ]);
      expect(await approvals()).toEqual([
        { ...githubRow, requiresMyApproval: provider === "GITHUB" },
        { ...gitlabRow, requiresMyApproval: provider === "GITLAB" },
      ]);

      await index.refresh();
      expect(index.getWarnings()).toEqual([]);
      expect(await approvals()).toEqual([
        { ...githubRow, requiresMyApproval: false },
        { ...gitlabRow, requiresMyApproval: false },
      ]);
    },
  );

  test("replaces account keys after reconciling a changed identity", async () => {
    const index = service();
    await index.refresh();
    github.actionCenterIdentity.mockResolvedValue("bob");
    gitlab.getSettings.mockResolvedValue({
      configured: true,
      baseUrl: "https://another.gitlab.example",
      viewer: { id: "2" },
    });

    await index.refresh();

    expect(index.currentAccountKey("GITHUB")).toBe("bob");
    expect(index.currentAccountKey("GITLAB")).toBe(
      "https://another.gitlab.example:2",
    );
    expect(
      await prisma.actionCenterRequest.count({
        where: { provider: "GITHUB", accountKey: { not: "bob" } },
      }),
    ).toBe(0);
  });

  test.each(["GITHUB", "GITLAB"] as const)(
    "does not restore %s account keys from an identity resolved before invalidation",
    async (provider) => {
      const index = service();
      await index.refresh();
      const started = deferred<void>();
      const released = deferred<void>();
      if (provider === "GITHUB")
        github.actionCenterIdentity.mockImplementationOnce(async () => {
          started.resolve();
          await released.promise;
          return "alice";
        });
      else
        gitlab.getSettings.mockImplementationOnce(async () => {
          started.resolve();
          await released.promise;
          return {
            configured: true,
            baseUrl: "https://gitlab.example",
            viewer: { id: "1" },
          };
        });

      const scan = index.refresh();
      await started.promise;
      index.invalidateAccount(provider);
      expect(index.currentAccountKey(provider)).toBeUndefined();
      released.resolve();
      await scan;
      expect(index.currentAccountKey(provider)).toBeUndefined();

      await index.refresh();
      expect(index.currentAccountKey(provider)).toBe(
        provider === "GITHUB" ? "alice" : "https://gitlab.example:1",
      );
    },
  );

  test("does not publish an account key when configuration changes during discovery", async () => {
    const index = service();
    await index.refresh();
    const started = deferred<void>();
    const released = deferred<void>();
    github.pullRequests.mockImplementationOnce(async () => {
      started.resolve();
      await released.promise;
      return {
        items: [request("old-account")],
        hasNextPage: false,
        endCursor: null,
      };
    });

    const scan = index.refresh();
    await started.promise;
    index.invalidateAccount("GITHUB");
    released.resolve();
    await scan;

    expect(index.currentAccountKey("GITHUB")).toBeUndefined();
    expect(index.currentAccountKey("GITLAB")).toBe("https://gitlab.example:1");
  });

  test("provider mutation events preserve known accounts when the connection is unchanged", async () => {
    vi.useFakeTimers();
    const events = new AsyncEventBus();
    vi.spyOn(agentEventBus, "iterate").mockImplementation((topic) =>
      events.iterate(topic),
    );
    const index = service();
    await index.refresh();
    index.start();

    events.publish(GITHUB_PIPELINE_STATUS_CHANGED_TOPIC, {});
    await Promise.resolve();
    expect(index.currentAccountKey("GITHUB")).toBe("alice");
    expect(index.currentAccountKey("GITLAB")).toBe("https://gitlab.example:1");

    events.publish(INTEGRATION_CONFIGURATION_CHANGED_TOPIC, {
      integrationConfigurationChanged: "github",
    });
    await Promise.resolve();
    expect(index.currentAccountKey("GITHUB")).toBe("alice");
    expect(index.currentAccountKey("GITLAB")).toBe("https://gitlab.example:1");

    await index.refresh();
    events.publish(INTEGRATION_CONFIGURATION_CHANGED_TOPIC, {
      integrationConfigurationChanged: "all",
    });
    await Promise.resolve();
    expect(index.currentAccountKey("GITHUB")).toBe("alice");
    expect(index.currentAccountKey("GITLAB")).toBe("https://gitlab.example:1");
  });

  test("deduplicates categories and retains my approved requests", async () => {
    github.pullRequests.mockResolvedValue({
      items: [request("both")],
      hasNextPage: false,
      endCursor: null,
    });
    github.actionCenterRequestState.mockResolvedValue({
      viewerHasApproved: true,
      canMerge: true,
      mergeBlockedReason: null,
    });
    await service().refresh();
    const rows = await prisma.actionCenterRequest.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      isMine: true,
      requiresMyApproval: false,
      reason: "READY_TO_MERGE",
    });
  });
  test("restores a dismissed approval and removes closed requests after complete discovery", async () => {
    const index = service();
    github.actionCenterRequestState.mockResolvedValue({
      viewerHasApproved: true,
      canMerge: true,
      mergeBlockedReason: null,
    });
    await index.refresh();
    expect(
      await prisma.actionCenterRequest.findFirst({ where: { isMine: false } }),
    ).toMatchObject({ requiresMyApproval: false });
    github.actionCenterRequestState.mockResolvedValue({
      viewerHasApproved: false,
      canMerge: true,
      mergeBlockedReason: null,
    });
    await index.refresh();
    expect(
      await prisma.actionCenterRequest.findFirst({ where: { isMine: false } }),
    ).toMatchObject({ requiresMyApproval: true, reason: "REVIEW_REQUIRED" });
    github.pullRequests.mockResolvedValue({
      items: [],
      hasNextPage: false,
      endCursor: null,
    });
    await index.refresh();
    expect(await prisma.actionCenterRequest.count()).toBe(0);
  });
  test("paginates discovery, excludes old requests, and preserves rows on partial failure", async () => {
    let afterCalls = 0;
    github.pullRequests.mockImplementation(async (_scope, _repo, options) => {
      if (options?.after) {
        afterCalls++;
        return {
          items: [request("second")],
          hasNextPage: false,
          endCursor: null,
        };
      }
      return {
        items: [
          request("first"),
          request("old", { createdAt: "2020-01-01T00:00:00Z" }),
        ],
        hasNextPage: true,
        endCursor: "next",
      };
    });
    const index = service();
    await index.refresh();
    expect(afterCalls).toBe(3);
    expect(await prisma.actionCenterRequest.count()).toBe(2);
    github.pullRequests.mockRejectedValue(new Error("Provider offline"));
    await index.refresh();
    expect(await prisma.actionCenterRequest.count()).toBe(2);
    expect(index.getWarnings().join()).toContain("Provider offline");
  });
  test("restores a dismissed GitHub approval after the explicit review request was removed", async () => {
    github.pullRequests.mockImplementation(async (_scope, _repo, options) => ({
      items: options?.reviewedByViewer ? [request("dismissed")] : [],
      hasNextPage: false,
      endCursor: null,
    }));
    github.actionCenterRequestState.mockResolvedValue({
      viewerHasApproved: false,
      viewerReviewState: "DISMISSED",
      canMerge: false,
      mergeBlockedReason: null,
    });
    await service().refresh();
    expect(await prisma.actionCenterRequest.findFirst()).toMatchObject({
      isMine: false,
      requiresMyApproval: true,
      reason: "REVIEW_REQUIRED",
    });
  });

  test("clears another account and disconnected provider records", async () => {
    const index = service();
    await index.refresh();
    github.actionCenterIdentity.mockResolvedValue(null);
    gitlab.getSettings.mockResolvedValue({
      configured: false,
      baseUrl: "https://gitlab.example",
      viewer: { id: "1" },
    });
    await index.refresh();
    expect(await prisma.actionCenterRequest.count()).toBe(0);
    expect(index.currentAccountKey("GITHUB")).toBeNull();
    expect(index.currentAccountKey("GITLAB")).toBeNull();
  });
  test("filters GitLab personal approval independently of overall approval", async () => {
    gitlab.mergeRequests.mockResolvedValue({
      items: [mergeRequest],
      nextPage: null,
    });
    gitlab.actionCenterApproval.mockResolvedValue(true);
    await service().refresh();
    expect(
      await prisma.actionCenterRequest.findFirst({
        where: { provider: "GITLAB" },
      }),
    ).toMatchObject({ isMine: true, requiresMyApproval: false });
    gitlab.actionCenterApproval.mockResolvedValue(false);
    await service().refresh();
    expect(
      await prisma.actionCenterRequest.findFirst({
        where: { provider: "GITLAB" },
      }),
    ).toMatchObject({ requiresMyApproval: true });
  });

  test.each([
    ["FAILED", "sha", "sha", "FAILED", true],
    ["SUCCESS", "sha", "sha", "READY_TO_MERGE", false],
    ["FAILED", "stale", "sha", "FAILED", false],
    ["FAILED", "sha", "other", "FAILED", false],
  ] as const)(
    "uses GitLab %s details for quick actions only on the current head (pipeline %s, MR %s)",
    async (pipelineStatus, pipelineSha, detailSha, reason, hasFailure) => {
      const pipelineUrl = "https://gitlab.example/x/y/-/pipelines/7";
      const headPipeline = {
        id: "7",
        projectId: "2",
        sha: pipelineSha,
        ref: "refs/merge-requests/7/head",
        source: "merge_request_event",
        mergeRequests: [],
        status: pipelineStatus,
        webUrl: pipelineUrl,
      };
      gitlab.mergeRequests.mockResolvedValue({
        items: [
          {
            id: "7",
            iid: 7,
            projectId: "2",
            title: "MR",
            state: "OPENED",
            sha: "sha",
            draft: false,
            headPipeline: detailSha === "sha" ? null : headPipeline,
            sourceBranch: "feature",
            sourceOrigin: "gitlab.example/fork/y",
            sourceProjectId: "3",
            webUrl: "https://gitlab.example/x/y/-/merge_requests/7",
            createdAt: now,
            updatedAt: now,
            approvalState: "NOT_REQUIRED",
          },
        ],
        nextPage: null,
      });
      gitlab.mergeReadiness.mockResolvedValue({
        mr: {
          state: "OPENED",
          sha: detailSha,
          detailedMergeStatus: "mergeable",
          headPipeline,
        },
        canMerge: true,
      });
      await service().refresh(["GITLAB"]);
      const row = await prisma.actionCenterRequest.findFirstOrThrow();
      expect(row.reason).toBe(reason);
      expect(JSON.parse(row.payloadJson).request).toMatchObject({
        approvalStatus: "NOT_REQUIRED",
        requiresMyApproval: true,
        sourceOrigin: "gitlab.example/fork/y",
        sourceProjectId: "3",
        pipelineStatus,
        pipelineUrl,
        failingPipelines: hasFailure
          ? [
              {
                provider: "GITLAB",
                id: "7",
                status: "FAILED",
                headSha: "sha",
                projectId: "2",
                url: pipelineUrl,
              },
            ]
          : [],
        canMerge: reason === "READY_TO_MERGE",
      });
    },
  );
});

describe("merge readiness", () => {
  test.each([
    "PENDING",
    "IN_PROGRESS",
    "FAILED",
    "FAILURE",
    "ERROR",
    "UNKNOWN",
  ])("never marks a %s pipeline ready", (pipeline) => {
    expect(actionCenterMergeReady(true, pipeline, "APPROVED")).toBe(false);
  });
  test.each(["REVIEW_REQUIRED", "CHANGES_REQUESTED", "UNKNOWN"])(
    "never marks %s approval ready",
    (approval) => {
      expect(actionCenterMergeReady(true, "SUCCESS", approval)).toBe(false);
    },
  );
  test("requires provider permission and a non-draft request", () => {
    expect(actionCenterMergeReady(false, "SUCCESS", "APPROVED")).toBe(false);
    expect(actionCenterMergeReady(true, "SUCCESS", "APPROVED", true)).toBe(
      false,
    );
    expect(actionCenterMergeReady(true, "SUCCESS", "APPROVED")).toBe(true);
    expect(actionCenterMergeReady(true, "NONE", "NOT_REQUIRED")).toBe(true);
  });
});
