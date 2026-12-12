import { afterEach, expect, test, vi } from "vitest";
import { GitLabService } from "@/services/gitlab/gitlab.service";
import type { GitLabMergeRequestView } from "@/services/gitlab/types";
import type { ServerServices } from "@/services/server-services";
import { prepareProviderAction } from "./providers";

vi.mock("@/services/integration-configuration-events", () => ({
  publishIntegrationConfiguration: vi.fn(),
}));

const mr = {
  id: "81",
  projectId: "12",
  projectPath: "group/project",
  iid: 4,
  state: "OPENED",
  sha: "a".repeat(40),
  updatedAt: "2026-01-10T12:00:00Z",
  targetBranch: "main",
} as GitLabMergeRequestView;

function setup() {
  const service = new GitLabService();
  const read = vi.spyOn(service, "mergeRequestState").mockResolvedValue(mr);
  const internal = service as unknown as {
    get(input: unknown): Promise<{ data: unknown }>;
    mutate(input: unknown): Promise<unknown>;
    connection(): Promise<{ baseUrl: string; token: string }>;
    logCall(input: unknown): Promise<void>;
    invalidateCache(id: string): Promise<void>;
  };
  const drafts = vi.spyOn(internal, "get").mockResolvedValue({ data: [] });
  const write = vi.spyOn(internal, "mutate").mockResolvedValue({});
  vi.spyOn(internal, "connection").mockResolvedValue({
    baseUrl: "https://gitlab.example/root",
    token: "private-token",
  });
  vi.spyOn(internal, "logCall").mockResolvedValue();
  const invalidate = vi.spyOn(internal, "invalidateCache").mockResolvedValue();
  const graphql = vi.fn();
  vi.stubGlobal("fetch", graphql);
  const prepare = (
    value: string,
    body?: string,
    phase: "preview" | "commit" = "preview",
  ) =>
    prepareProviderAction(
      {
        phase,
        action: "gitlabReview",
        requestId: "request",
        target: "gitlab-merge-request:12:4",
        value,
        values: body ? [body] : [],
      },
      { gitLabService: service } as ServerServices,
      null,
    );
  return { prepare, read, drafts, write, graphql, invalidate };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("comments post only the supplied text without touching the pending review", async () => {
  const { prepare, drafts, write, graphql } = setup();
  const plan = await prepare("COMMENT", " Looks good ");
  expect(write).not.toHaveBeenCalled();
  expect(await plan.perform()).toEqual({ status: "submitted" });
  expect(drafts).not.toHaveBeenCalled();
  expect(graphql).not.toHaveBeenCalled();
  expect(write).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      method: "POST",
      path: "/projects/12/merge_requests/4/notes",
      body: { body: "Looks good" },
    }),
  );
  await expect(
    prepare("COMMENT", "Hello\n /submit_review approve"),
  ).rejects.toMatchObject({ status: 409 });
});

test.each(["APPROVE", "REQUEST_CHANGES"])(
  "%s checks for drafts again at commit without caching private notes",
  async (outcome) => {
    const { prepare, drafts, write, graphql } = setup();
    await prepare(outcome);
    drafts.mockResolvedValue({ data: [{ note: "private" }] });
    await expect(prepare(outcome, undefined, "commit")).rejects.toMatchObject({
      status: 409,
    });
    expect(drafts).toHaveBeenCalledTimes(2);
    expect(drafts).toHaveBeenLastCalledWith(
      expect.objectContaining({
        path: "/projects/12/merge_requests/4/draft_notes",
        maxAgeSeconds: 0,
        force: true,
        allowStaleOnError: false,
      }),
    );
    expect(write).not.toHaveBeenCalled();
    expect(graphql).not.toHaveBeenCalled();
  },
);

test("a rejected SHA-bound approval never posts the follow-up note", async () => {
  const { prepare, write } = setup();
  const plan = await prepare("APPROVE", "Ship it");
  write.mockRejectedValueOnce(new Error("409 Conflict"));
  await expect(plan.perform()).rejects.toThrow("409 Conflict");
  expect(write).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      method: "POST",
      path: "/projects/12/merge_requests/4/approve",
      body: { sha: mr.sha },
    }),
  );
});

test("a draft created during confirmation stops dispatch", async () => {
  const { prepare, drafts, write } = setup();
  const plan = await prepare("APPROVE");
  drafts.mockResolvedValue({ data: [{ note: "private" }] });
  expect(await plan.perform()).toEqual({ status: "unchanged" });
  expect(write).not.toHaveBeenCalled();
});

test("the approval is partial if the separate note fails", async () => {
  const { prepare, write } = setup();
  const plan = await prepare("APPROVE", "Ship it");
  write.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("offline"));
  expect(await plan.perform()).toEqual({ status: "partial" });
  expect(write).toHaveBeenCalledTimes(2);
  expect(write).toHaveBeenLastCalledWith(
    expect.objectContaining({
      path: "/projects/12/merge_requests/4/notes",
      body: { body: "Ship it" },
    }),
  );
});

test("requests changes directly without submitting draft notes or quick actions", async () => {
  const { prepare, write, graphql, invalidate } = setup();
  const plan = await prepare("REQUEST_CHANGES");
  graphql.mockResolvedValueOnce(
    Response.json({
      data: {
        mergeRequestRequestChanges: { errors: [], mergeRequest: { id: "81" } },
      },
    }),
  );
  expect(await plan.perform()).toEqual({ status: "submitted" });
  expect(write).not.toHaveBeenCalled();
  expect(graphql).toHaveBeenCalledOnce();
  const [url, request] = graphql.mock.calls[0];
  expect(String(url)).toBe("https://gitlab.example/root/api/graphql");
  expect(request.method).toBe("POST");
  expect(JSON.parse(request.body)).toEqual({
    query: expect.stringContaining("mergeRequestRequestChanges("),
    variables: { projectPath: "group/project", iid: "4" },
  });
  expect(invalidate).toHaveBeenCalledExactlyOnceWith("12");
});

test("a failed change request does not post the note", async () => {
  const { prepare, write, graphql } = setup();
  const plan = await prepare("REQUEST_CHANGES", "Update the tests");
  graphql.mockResolvedValueOnce(
    Response.json({
      data: {
        mergeRequestRequestChanges: {
          errors: ["Not allowed"],
          mergeRequest: null,
        },
      },
    }),
  );
  await expect(plan.perform()).rejects.toThrow("could not request changes");
  expect(write).not.toHaveBeenCalled();
});

test("retargeted merge requests are skipped after confirmation", async () => {
  const { prepare, read, write } = setup();
  const plan = await prepare("APPROVE");
  read.mockResolvedValue({ ...mr, targetBranch: "release" });
  expect(await plan.perform()).toEqual({ status: "unchanged" });
  expect(write).not.toHaveBeenCalled();
});
