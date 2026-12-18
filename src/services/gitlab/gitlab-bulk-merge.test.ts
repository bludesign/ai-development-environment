import { beforeEach, expect, test, vi } from "vitest";
import type { BulkMergeReview } from "@/services/worktrees/bulk-merge-review";
import { GitLabRequestError, GitLabService } from "./gitlab.service";
import type { GitLabMergeRequestView } from "./types";

const mock = vi.hoisted(() => ({ markSubmitted: vi.fn() }));
vi.mock("@/services/operation-locks/operation-locks.service", () => ({
  hasLocalSourceWorktrees: vi.fn().mockResolvedValue(false),
  recoverMergeReservations: vi.fn(),
  withMergeReservation: async (
    _origin: string,
    _branch: string,
    action: (reservation: {
      markSubmitted: typeof mock.markSubmitted;
    }) => Promise<unknown>,
  ) => action(mock),
}));

const review: BulkMergeReview = {
  itemId: "item",
  headSha: "a".repeat(40),
  sourceOrigin: "gitlab.example/team/fork",
  sourceBranch: "feature",
  targetBranch: "main",
  instanceUrl: "https://gitlab.example",
};
const input = { projectId: "21", iid: 42, sha: review.headSha };
const actionCenter = { ...review, requireActionCenterReadiness: true };
const request = {
  state: "OPENED",
  sourceProjectId: "8",
  sourceBranch: review.sourceBranch,
  targetBranch: review.targetBranch,
  sha: review.headSha,
  detailedMergeStatus: "mergeable",
} as GitLabMergeRequestView;

function setup() {
  const service = new GitLabService();
  const state = vi
    .spyOn(service, "mergeRequestState")
    .mockResolvedValue(request);
  vi.spyOn(service, "mergeProject").mockResolvedValue({
    web_url: `https://${review.sourceOrigin}`,
  } as Awaited<ReturnType<GitLabService["mergeProject"]>>);
  const mutate = vi.spyOn(
    service as unknown as {
      mutate(input: Record<string, unknown>): Promise<unknown>;
    },
    "mutate",
  );
  const get = vi.spyOn(
    service as unknown as {
      get(input: Record<string, unknown>): Promise<unknown>;
    },
    "get",
  );
  return { service, state, mutate, get };
}

beforeEach(() => vi.clearAllMocks());

test.each([
  ["FAILED", 0, "pipeline failed"],
  ["RUNNING", 0, "Wait for checks"],
  ["SUCCESS", 1, "approval status"],
  ["SUCCESS", null, "approval status"],
] as const)(
  "rechecks Action Center with %s CI and %s approvals left",
  async (status, left, message) => {
    const { service, state, mutate, get } = setup();
    state.mockResolvedValueOnce(request).mockResolvedValueOnce({
      ...request,
      headPipeline: {
        status,
        sha: request.sha,
      } as GitLabMergeRequestView["headPipeline"],
    });
    if (left == null)
      get.mockRejectedValueOnce(new Error("Approval unavailable"));
    else
      get.mockResolvedValueOnce({
        data: { approvals_required: 1, approvals_left: left },
      });
    await expect(
      service.mergeMergeRequestDirect(input, actionCenter),
    ).rejects.toThrow(message);
    expect(get).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "/projects/21/merge_requests/42/approvals",
        force: true,
        allowStaleOnError: false,
      }),
    );
    expect(mock.markSubmitted).not.toHaveBeenCalled();
    expect(mutate).not.toHaveBeenCalled();
  },
);

test("rejects a green Action Center pipeline belonging to an older commit", async () => {
  const { service, state, get, mutate } = setup();
  state.mockResolvedValueOnce(request).mockResolvedValueOnce({
    ...request,
    headPipeline: {
      status: "SUCCESS",
      sha: "old-head",
      source: "push",
    } as GitLabMergeRequestView["headPipeline"],
  });
  get.mockResolvedValueOnce({ data: { approvals_required: 0 } });
  await expect(
    service.mergeMergeRequestDirect(input, actionCenter),
  ).rejects.toThrow("reviewed revision");
  expect(mock.markSubmitted).not.toHaveBeenCalled();
  expect(mutate).not.toHaveBeenCalled();
});

test.each(["SUCCESS", "SKIPPED", null] as const)(
  "accepts Action Center requests with %s CI and no required approvals",
  async (status) => {
    const { service, state, get, mutate } = setup();
    state.mockResolvedValueOnce(request).mockResolvedValueOnce({
      ...request,
      headPipeline:
        status &&
        ({
          status,
          sha: request.sha,
        } as GitLabMergeRequestView["headPipeline"]),
    });
    get.mockResolvedValueOnce({ data: { approvals_required: 0 } });
    mutate.mockResolvedValueOnce({
      state: "merged",
      source_project_id: 8,
      source_branch: review.sourceBranch,
      target_branch: review.targetBranch,
      sha: input.sha,
      author: { id: 1 },
    });
    await expect(
      service.mergeMergeRequestDirect(input, actionCenter),
    ).resolves.toMatchObject({
      state: "MERGED",
    });
    expect(mock.markSubmitted).toHaveBeenCalledOnce();
  },
);

test("rejects a target change before sending a merge", async () => {
  const { service, state, mutate } = setup();
  state
    .mockResolvedValueOnce(request)
    .mockResolvedValueOnce({ ...request, targetBranch: "release" });
  await expect(service.mergeMergeRequestDirect(input, review)).rejects.toThrow(
    "reviewed GitLab source, target or merge readiness changed",
  );
  expect(mock.markSubmitted).not.toHaveBeenCalled();
  expect(mutate).not.toHaveBeenCalled();
});

test("uses the reviewed SHA and treats a provider 409 with a new source as stale review", async () => {
  const { service, state, mutate } = setup();
  state
    .mockResolvedValueOnce(request)
    .mockResolvedValueOnce(request)
    .mockResolvedValueOnce({ ...request, sha: "b".repeat(40) });
  mutate.mockRejectedValueOnce(new GitLabRequestError("SHA mismatch", 409));
  await expect(service.mergeMergeRequestDirect(input, review)).rejects.toThrow(
    "reviewed GitLab source or target changed",
  );
  expect(mutate).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      expectedBaseUrl: review.instanceUrl,
      body: expect.objectContaining({ sha: review.headSha }),
    }),
  );
});

test("verifies exact review identity when recovering an ambiguous response", async () => {
  const { service, state, mutate } = setup();
  const merged = { ...request, state: "MERGED" };
  state
    .mockResolvedValueOnce(request)
    .mockResolvedValueOnce(request)
    .mockResolvedValueOnce(merged);
  mutate.mockRejectedValueOnce(
    new GitLabRequestError("Could not decode response", 200),
  );
  await expect(service.mergeMergeRequestDirect(input, review)).resolves.toBe(
    merged,
  );

  state
    .mockResolvedValueOnce(request)
    .mockResolvedValueOnce(request)
    .mockResolvedValueOnce({ ...merged, targetBranch: "release" });
  mutate.mockRejectedValueOnce(new Error("Connection lost"));
  await expect(
    service.mergeMergeRequestDirect(input, review),
  ).rejects.toMatchObject({ mergeOutcomeUnknown: true });
  expect(mutate).toHaveBeenCalledTimes(2);
});
