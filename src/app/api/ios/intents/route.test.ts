// @vitest-environment node
import { randomUUID } from "node:crypto";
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
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { PrismaClient } from "@/generated/prisma/client";
import { resetRateLimitsForTests } from "@/lib/ios-registration-request";

const mocks = vi.hoisted(() => ({
  getPrismaClient: vi.fn(),
  requireUserPrincipal: vi.fn(),
  crossOriginError: vi.fn(),
  dismiss: vi.fn(),
  ticketActionState: vi.fn(),
  ticketTransitions: vi.fn(),
  transitionTicket: vi.fn(),
  assignableUsers: vi.fn(),
  assignTicket: vi.fn(),
  updateTicket: vi.fn(),
  worktreeReviewerAssignment: vi.fn(),
  reviewThreadStates: vi.fn(),
  reviewThreads: vi.fn(),
  comments: vi.fn(),
  setReviewThreadResolved: vi.fn(),
  getCacheEntry: vi.fn(),
  addComment: vi.fn(),
  providerCatalog: vi.fn(),
  lifecycle: vi.fn(),
  currentWorkflowRun: vi.fn(),
  cancelActionsWorkflowRun: vi.fn(),
  pipeline: vi.fn(),
  pipelineJobs: vi.fn(),
  externalPipelineActionRevision: vi.fn(),
  dispatchPipelineAction: vi.fn(),
}));
vi.mock("@/data/prisma-client", () => ({
  getPrismaClient: mocks.getPrismaClient,
}));
vi.mock("@/services/auth", async (original) => ({
  ...(await original<object>()),
  requireUserPrincipal: mocks.requireUserPrincipal,
  crossOriginError: mocks.crossOriginError,
}));
vi.mock("@/services/server-services", () => ({
  getServerServices: () => ({
    notificationsService: mocks,
    jiraService: mocks,
    reviewersService: mocks,
    cacheServerService: mocks,
    runsService: mocks,
    gitHubService: { ...mocks, autoRetryCredentialsReady: async () => true },
    gitLabService: mocks,
  }),
}));
import { PrincipalResolutionError } from "@/services/auth";
import { GET, POST } from "./route";
import { POST as entities } from "./entities/route";

const user = {
  kind: "user",
  userId: "user1",
  sessionId: "session1",
  email: "test@example.com",
};
const directory = mkdtempSync(join(tmpdir(), "ios-intents-"));
let db: InstanceType<typeof PrismaClient>;
beforeAll(async () => {
  const path = join(directory, "test.db");
  const database = new Database(path);
  database.transaction(() => {
    for (const migration of readdirSync("prisma/migrations").toSorted()) {
      const file = join("prisma/migrations", migration, "migration.sql");
      if (existsSync(file)) database.exec(readFileSync(file, "utf8"));
    }
  })();
  database.close();
  db = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: path }) });
  mocks.getPrismaClient.mockResolvedValue(db);
  await db.user.create({
    data: { id: user.userId, email: user.email, name: "Owner" },
  });
  await db.appNotification.create({
    data: {
      id: "notice",
      dedupeKey: "notice",
      typeKey: "work",
      title: "Sensitive title",
      body: "secret",
      href: "/private",
      resourceId: "1",
      resourceKind: "PLAN",
      sidebarRequested: true,
      browserRequested: false,
      webPushRequested: false,
    },
  });
  await db.agentRun.create({
    data: {
      id: "item:id",
      kind: "PLAN",
      displayNumber: 27,
      provider: "CODEX",
      repositoryName: "repo",
      model: "model",
      initialPrompt: "Secret long prompt",
    },
  });
  await db.iosDevice.create({
    data: {
      id: "device123",
      udid: "secret-udid",
      displayName: "Sensitive name",
    },
  });
  await db.sseEndpoint.create({
    data: {
      id: "endpoint",
      name: "private",
      token: "secret-token",
      forwardUrl: "https://private.example",
    },
  });
  await db.signingOperation.create({
    data: {
      id: "sign",
      kind: "INSTALL",
      status: "FAILED",
      error: "private failure",
    },
  });
  await db.app.create({
    data: {
      id: "app1",
      name: "Console",
      normalizedName: "console",
      description: "Secret app description",
    },
  });
}, 60_000);

afterAll(async () => {
  await db?.$disconnect();
  rmSync(directory, { recursive: true, force: true });
});
beforeEach(() => {
  vi.clearAllMocks();
  resetRateLimitsForTests("ios-intents");
  mocks.requireUserPrincipal.mockResolvedValue(user);
  mocks.crossOriginError.mockReturnValue(null);
  mocks.dismiss.mockResolvedValue(true);
  mocks.externalPipelineActionRevision.mockResolvedValue("revision-one");
  mocks.ticketActionState.mockResolvedValue({
    id: "jira",
    key: "PROJ-123",
    statusId: "open",
    updatedAt: "v1",
  });
});
const request = (body: unknown) =>
  new Request("http://localhost/api/ios/intents", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
function input(action = "dismissNotification", target = "notification:notice") {
  return { phase: "preview", action, target, requestId: randomUUID() };
}
async function review(action: ReturnType<typeof input> & { value?: string }) {
  const response = await POST(request(action));
  expect(response.status).toBe(200);
  const result = await response.json();
  expect(result.status).toBe("ready");
  return { ...action, phase: "commit", token: result.token };
}

test("requires a user session, blocks cross-origin requests and serves only the supported actions", async () => {
  mocks.requireUserPrincipal.mockRejectedValueOnce(
    new PrincipalResolutionError("Sign in"),
  );
  expect((await POST(request(input()))).status).toBe(401);
  mocks.crossOriginError.mockReturnValueOnce(
    new Response(null, { status: 403 }),
  );
  expect((await entities(request({}))).status).toBe(403);
  const response = await GET(new Request("http://localhost/api/ios/intents"));
  expect(response.headers.get("cache-control")).toBe("no-store");
  const { version, actions } = await response.json();
  expect(version).toBe(1);
  expect(actions).toContain("retryBuild");
  expect(actions).not.toContain("merge");
  expect((await POST(request(input("deleteAll")))).status).toBe(400);
  expect((await POST(request({ ...input(), phase: "commit" }))).status).toBe(
    409,
  );
  expect(mocks.dismiss).not.toHaveBeenCalled();
});

test("projects only safe metadata, percent-encodes IDs and preserves batch order with missing entities", async () => {
  const results = await (await entities(request({}))).json();
  expect(results.items).toHaveLength(3);
  expect(JSON.stringify(results)).not.toMatch(/secret|sensitive|private/i);
  const keys = ["plan:item%3Aid", "app:missing", "app:app1"];
  const selected = await (await entities(request({ keys }))).json();
  expect(selected.items.map((item: { key: string }) => item.key)).toEqual([
    keys[0],
    keys[2],
  ]);
  const plans = await (
    await entities(
      request({ kind: "PLAN", status: "IN_PROGRESS", query: "#27" }),
    )
  ).json();
  expect(plans.items[0].title).toBe("Plan #27");
  const paired = await (
    await entities(request({ kind: "plan, SESSION", status: "RUNNING,PAUSED" }))
  ).json();
  expect(paired.items).toEqual(plans.items);
  expect((await entities(request({ keys: ["plan:%invalid"] }))).status).toBe(
    400,
  );
});

test("previews do not change server work, and concurrent confirmation and replay dispatch once", async () => {
  const commit = await review(input());
  expect(mocks.dismiss).not.toHaveBeenCalled();
  const states = await Promise.all([
    POST(request(commit)),
    POST(request(commit)),
  ]);
  expect(states.every((response) => response.ok)).toBe(true);
  expect(await (await POST(request(commit))).json()).toMatchObject({
    status: "submitted",
  });
  expect(mocks.dismiss).toHaveBeenCalledTimes(1);
  expect(mocks.dismiss).toHaveBeenCalledWith("notice");
});

test("binds confirmation to session, exact inputs, revision, token and expiry without storing composed content", async () => {
  const commit = await review({
    ...input("jiraComment", "ticket:PROJ-123"),
    value: "Private draft",
  });
  const receipt = await db.iosIntentReceipt.findFirstOrThrow({
    where: { requestId: commit.requestId },
  });
  expect(JSON.stringify(receipt)).not.toContain("Private draft");
  expect(JSON.stringify(receipt)).not.toContain(commit.token);
  mocks.requireUserPrincipal.mockResolvedValueOnce({
    ...user,
    sessionId: "session2",
  });
  for (const change of [
    {},
    { value: "other" },
    { token: "other" },
    { target: "ticket:PROJ-456" },
  ]) {
    expect((await POST(request({ ...commit, ...change }))).status).toBe(409);
  }
  mocks.ticketActionState.mockResolvedValueOnce({
    id: "jira",
    key: "PROJ-123",
    statusId: "open",
    updatedAt: "v2",
  });
  expect((await POST(request(commit))).status).toBe(409);
  await db.iosIntentReceipt.updateMany({
    where: { requestId: commit.requestId },
    data: { createdAt: new Date(0) },
  });
  expect((await POST(request(commit))).status).toBe(409);
  expect(mocks.addComment).not.toHaveBeenCalled();
});

test("an uncertain provider outcome never repeats a comment or exposes provider details", async () => {
  mocks.addComment.mockRejectedValueOnce(new Error("secret"));
  const commit = await review({
    ...input("jiraComment", "ticket:PROJ-123"),
    value: "Hello",
  });
  for (let i = 0; i < 2; i++) {
    const result = await (await POST(request(commit))).json();
    expect(result.status).toBe("uncertain");
    expect(JSON.stringify(result)).not.toContain("secret");
  }
  expect(mocks.addComment).toHaveBeenCalledTimes(1);
});

test("rejects a changed GitHub workflow attempt before dispatching cancellation", async () => {
  const run = {
    id: "9",
    codebaseRepositoryId: "repo",
    repository: "o/r",
    runNumber: 9,
    status: "IN_PROGRESS",
    runAttempt: 1,
  };
  mocks.currentWorkflowRun.mockResolvedValue(run);
  const commit = await review(input("cancelCI", "github-run:repo:9"));
  mocks.currentWorkflowRun.mockResolvedValue({ ...run, runAttempt: 2 });
  expect((await POST(request(commit))).status).toBe(409);
  expect(mocks.cancelActionsWorkflowRun).not.toHaveBeenCalled();
});

test.each(["retryCI", "cancelCI"])(
  "rejects %s if the selected external script changes",
  async (action) => {
    const status = action === "retryCI" ? "FAILED" : "RUNNING";
    mocks.pipeline.mockResolvedValue({
      id: "7",
      projectId: "99",
      status,
      sha: "abc",
    });
    mocks.pipelineJobs.mockResolvedValue([
      { id: "55", kind: "EXTERNAL", status, canRetry: true, canCancel: true },
    ]);
    const commit = await review(input(action, "gitlab-pipeline:99:7"));
    mocks.externalPipelineActionRevision.mockResolvedValue("revision-two");
    expect((await POST(request(commit))).status).toBe(409);
    expect(mocks.dispatchPipelineAction).not.toHaveBeenCalled();
  },
);

test("surfaces partially completed GitLab pipeline work and refuses a second dispatch", async () => {
  mocks.pipeline.mockResolvedValue({
    id: "7",
    projectId: "99",
    status: "FAILED",
    sha: "abc",
  });
  mocks.pipelineJobs.mockResolvedValue([
    { id: "55", kind: "EXTERNAL", status: "FAILED", canRetry: true },
  ]);
  mocks.dispatchPipelineAction.mockResolvedValue({
    execution: { status: "PARTIAL" },
  });
  const commit = await review(input("retryCI", "gitlab-pipeline:99:7"));
  for (let i = 0; i < 2; i++)
    expect(await (await POST(request(commit))).json()).toMatchObject({
      status: "partial",
    });
  expect(mocks.dispatchPipelineAction).toHaveBeenCalledTimes(1);
  expect(mocks.dispatchPipelineAction.mock.calls[0].at(-1)).toMatchObject({
    externalJobs: [{ id: "55" }],
    nativeAllowed: false,
    reviewedExternalRevision: "revision-one",
  });
});

test("shows the effective Jira resolution and rejects a changed default", async () => {
  const transition = (id: string) => ({
    id: "31",
    toStatus: "Done",
    fields: [
      {
        id: "resolution",
        name: "Resolution",
        allowedValues: [
          { id: "1", name: "Fixed" },
          { id: "2", name: "Won't Fix" },
        ],
      },
    ],
    resolvedFields: { resolution: { id } },
    unresolvedRequiredFields: [],
  });
  mocks.ticketTransitions.mockResolvedValue([transition("1")]);
  const action = { ...input("jiraTransition", "ticket:PROJ-123"), value: "31" };
  const preview = await (await POST(request(action))).json();
  expect(preview.summary).toContain("Resolution = Fixed");
  mocks.ticketTransitions.mockResolvedValue([transition("2")]);
  const commit = { ...action, phase: "commit", token: preview.token };
  expect((await POST(request(commit))).status).toBe(409);
  expect(mocks.transitionTicket).not.toHaveBeenCalled();
  const fresh = await review({ ...action, requestId: randomUUID() });
  expect((await POST(request(fresh))).status).toBe(200);
  expect(mocks.transitionTicket).toHaveBeenCalledWith(
    "PROJ-123",
    "31",
    transition("2"),
  );
});

test("private inventory requires explicit keys or kinds and omits device, cache, signing and endpoint secrets", async () => {
  mocks.getCacheEntry.mockResolvedValue({
    id: "123",
    key: "secret-cache-key",
    scope: "private",
    locationId: "secret-location",
    updatedAt: 1700000000000,
  });
  const keys = [
    "sse-endpoint:endpoint",
    "signing-operation:sign",
    "device:device123",
    "actions-cache-entry:123",
  ];
  const { items } = await (await entities(request({ keys }))).json();
  expect(items.map((row: { key: string }) => row.key)).toEqual(keys);
  expect(JSON.stringify(items)).not.toMatch(/secret|private|sensitive/i);
  expect(items[3].updatedAt).toBe("2023-11-14T22:13:20.000Z");
  expect(mocks.getCacheEntry).toHaveBeenCalledTimes(1);
  const selected = await (
    await entities(
      request({ kind: "SIGNING_OPERATION,DEVICE", status: "failed" }),
    )
  ).json();
  expect(selected.items).toEqual([items[1]]);
});

test("looks up eligible reviewers by exact name, username or ID without hiding ambiguous matches", async () => {
  mocks.worktreeReviewerAssignment.mockResolvedValue({
    requestOpen: true,
    requirements: [{ candidateReviewerIds: ["a", "b"] }],
    reviewers: [
      { id: "a", name: "Alex", username: "one" },
      { id: "b", name: "Alex", username: "two" },
      { id: "c", name: "Alex", username: "three" },
    ],
  });
  const lookup = async (query: string) =>
    (
      await (
        await entities(
          request({
            query,
            limit: 1,
            optionsFor: "assignReviewers",
            target: "worktree:tree",
          }),
        )
      ).json()
    ).items;
  expect(await lookup("alex")).toEqual([
    { kind: "OPTION", key: "a", title: "Alex", href: "" },
    { kind: "OPTION", key: "b", title: "Alex", href: "" },
  ]);
  expect(await lookup("@two")).toEqual([
    { kind: "OPTION", key: "b", title: "@two", href: "" },
  ]);
  expect(await lookup("a")).toEqual([
    { kind: "OPTION", key: "a", title: "Alex (@one)", href: "" },
  ]);
  expect(await lookup("@three")).toEqual([]);
});

test("checks the exact Jira account ID before dispatch and rejects unsupported edits", async () => {
  const person = { accountId: "id:123", displayName: "New Name" };
  mocks.assignableUsers.mockResolvedValueOnce([]).mockResolvedValue([person]);
  const query = {
    optionsFor: "jiraAssign",
    target: "ticket:PROJ-123",
    query: person.accountId,
  };
  const { items } = await (await entities(request(query))).json();
  expect(items).toEqual([
    {
      kind: "OPTION",
      key: person.accountId,
      title: person.displayName,
      href: "",
    },
  ]);
  const commit = await review({
    ...input("jiraAssign", query.target),
    value: person.accountId,
  });
  expect((await POST(request(commit))).status).toBe(200);
  expect(mocks.assignableUsers).toHaveBeenLastCalledWith(
    "PROJ-123",
    "",
    person.accountId,
  );
  expect(mocks.assignTicket).toHaveBeenCalledWith("PROJ-123", person.accountId);
  const edit = {
    ...input("jiraUpdate", query.target),
    value: JSON.stringify({ assignee: "someone" }),
  };
  expect((await POST(request(edit))).status).toBe(400);
  expect(mocks.updateTicket).not.toHaveBeenCalled();
});

test("a GitHub thread lookup refreshes the thread and blocks resolution after a new commit", async () => {
  const target = "github-thread:thread";
  const thread = {
    id: "thread",
    isResolved: false,
    viewerCanResolve: true,
    pullRequest: {
      id: "pr",
      state: "OPEN",
      number: 12,
      headRefOid: "one",
      repository: { nameWithOwner: "org/repo" },
    },
    comments: {
      totalCount: 1,
      nodes: [{ id: "comment", updatedAt: "2026-10-01T00:00:00Z" }],
    },
  };
  mocks.reviewThreadStates.mockResolvedValue([thread]);
  const { items } = await (await entities(request({ keys: [target] }))).json();
  expect(items[0]).toMatchObject({ key: target, status: "OPEN" });
  const commit = await review(input("resolveThread", target));
  mocks.reviewThreadStates.mockResolvedValue([
    { ...thread, pullRequest: { ...thread.pullRequest, headRefOid: "two" } },
  ]);
  expect((await POST(request(commit))).status).toBe(409);
  expect(mocks.setReviewThreadResolved).not.toHaveBeenCalled();
});

test("paired discussion search works with a single provider, and errors stay private", async () => {
  mocks.reviewThreads.mockRejectedValue(new Error("secret connection details"));
  mocks.comments.mockResolvedValue({
    threads: [
      {
        mergeRequest: { projectId: "7", iid: 4 },
        discussion: {
          id: "thread",
          notes: [{ resolvable: true, resolved: false }],
        },
      },
    ],
  });
  const paired = await (
    await entities(request({ kind: "GITHUB_THREAD,GITLAB_DISCUSSION" }))
  ).json();
  expect(paired.items).toMatchObject([
    { key: "gitlab-discussion:7:4:thread", status: "OPEN" },
  ]);
  const single = await entities(request({ kind: "GITHUB_THREAD" }));
  expect(single.status).toBe(503);
  expect(await single.text()).not.toContain("secret");
});
