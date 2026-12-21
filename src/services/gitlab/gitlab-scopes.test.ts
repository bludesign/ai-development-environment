import { afterEach, describe, expect, test, vi } from "vitest";
import { GitLabRequestError, GitLabService } from "./gitlab.service";
import type { GitLabMergeRequestView, GitLabPipelineView } from "./types";

const database = vi.hoisted(() => ({
  gitLabProject: { findUnique: vi.fn() },
  codebase: { findMany: vi.fn() },
}));
vi.mock("@/data/prisma-client", () => ({
  getPrismaClient: async () => database,
}));

const user = {
  id: 7,
  username: "alice",
  name: "Alice",
  web_url: "https://gitlab.example/alice",
};
const mr = (
  project: number,
  iid: number,
  updated = "2026-11-01T12:00:00Z",
) => ({
  id: project * 100 + iid,
  project_id: project,
  source_project_id: project,
  iid,
  title: `Request ${iid}`,
  state: "opened",
  web_url: `https://gitlab.example/team/app/-/merge_requests/${iid}`,
  source_branch: "feature",
  target_branch: "main",
  sha: "head",
  author: user,
  created_at: updated,
  updated_at: updated,
});
const pipeline = (id: number, ref: string, status = "running") => ({
  id,
  project_id: 1,
  ref,
  sha: `sha-${id}`,
  source: "push",
  status,
  web_url: `https://gitlab.example/pipelines/${id}`,
});
type ReadInput = {
  path: string;
  query?: Record<string, unknown>;
  force?: boolean;
  operation?: string;
};
type Internals = {
  get(input: ReadInput): Promise<{ data: unknown[]; headers: Headers }>;
  enrichMergeRequest(
    value: GitLabMergeRequestView,
  ): Promise<GitLabMergeRequestView>;
  enrichPipelines(
    project: string,
    values: GitLabPipelineView[],
  ): Promise<GitLabPipelineView[]>;
  observePipelines(values: GitLabPipelineView[]): Promise<void>;
};

function setup() {
  const service = new GitLabService();
  const internal = service as unknown as Internals;
  vi.spyOn(service, "getSettings").mockResolvedValue({
    configured: true,
  } as never);
  vi.spyOn(service, "projects").mockResolvedValue([
    { id: "1", enabled: true },
    { id: "2", enabled: true },
    { id: "3", enabled: false },
  ] as never);
  vi.spyOn(internal, "enrichMergeRequest").mockImplementation(
    async (value) => value,
  );
  vi.spyOn(internal, "enrichPipelines").mockImplementation(
    async (_project, values) => values,
  );
  vi.spyOn(internal, "observePipelines").mockResolvedValue();
  const read = vi.spyOn(internal, "get").mockResolvedValue({
    data: [],
    headers: new Headers({ "x-next-page": "" }),
  });
  database.gitLabProject.findUnique.mockResolvedValue({
    webUrl: "https://gitlab.example/team/app",
    defaultBranch: "main",
  });
  database.codebase.findMany.mockResolvedValue([
    { branch: "main", worktrees: [{ branch: "feature" }] },
  ]);
  return { service, internal, read };
}
afterEach(() => vi.restoreAllMocks());

describe("GitLab user and managed project scopes", () => {
  test("returns a same-project branch match without a global search", async () => {
    const { service, read } = setup();
    read.mockResolvedValue({ data: [mr(1, 7)], headers: new Headers() });
    await expect(
      service.mergeRequestForBranch("1", "feature"),
    ).resolves.toMatchObject({
      projectId: "1",
      sourceProjectId: "1",
      iid: 7,
    });
    expect(read).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "/projects/1/merge_requests",
        query: expect.objectContaining({
          scope: "all",
          state: "opened",
          source_branch: "feature",
        }),
      }),
    );
  });

  test("matches the source project across pages even when another fork opened the latest MR", async () => {
    const { service, read } = setup();
    const incoming = { ...mr(1, 7), source_project_id: 2 };
    const outgoing = { ...mr(2, 8), source_project_id: 1 };
    read.mockImplementation(async ({ path, query }) => {
      const scoped = path === "/projects/1/merge_requests";
      const first = query?.page === 1;
      return {
        data: scoped || first ? [incoming] : [outgoing],
        headers: new Headers({ "x-next-page": first ? "2" : "3" }),
      };
    });
    await expect(
      service.mergeRequestForBranch("1", "feature", true),
    ).resolves.toMatchObject({
      projectId: "2",
      sourceProjectId: "1",
      iid: 8,
    });
    expect(read).toHaveBeenCalledTimes(3);
    expect(read).toHaveBeenLastCalledWith(
      expect.objectContaining({
        path: "/merge_requests",
        force: true,
        allowStaleOnError: false,
        query: expect.objectContaining({
          scope: "all",
          state: "opened",
          source_branch: "feature",
          page: 2,
        }),
      }),
    );
  });

  test("does not link an incoming fork MR to the target project's branch", async () => {
    const { service, read } = setup();
    read.mockResolvedValue({
      data: [{ ...mr(1, 7), source_project_id: 2 }],
      headers: new Headers(),
    });
    await expect(
      service.mergeRequestForBranch("1", "feature"),
    ).resolves.toBeNull();
  });

  test("does not report absence when the global branch search exceeds its limit", async () => {
    const { service, read } = setup();
    read.mockImplementation(async ({ query }) => ({
      data: [mr(2, 1)],
      headers: new Headers({
        "x-next-page": String(Number(query?.page ?? 0) + 1),
      }),
    }));
    await expect(service.mergeRequestForBranch("1", "feature")).rejects.toThrow(
      "page limit",
    );
    expect(read).toHaveBeenCalledTimes(11);
  });

  test("keeps a branch lookup inconclusive if source verification or pagination fails", async () => {
    const { service, read } = setup();
    read.mockRejectedValueOnce(new Error("Inaccessible project"));
    await expect(service.mergeRequestForBranch("1", "feature")).rejects.toThrow(
      "Inaccessible project",
    );
    expect(read).toHaveBeenCalledOnce();
    read
      .mockResolvedValueOnce({ data: [], headers: new Headers() })
      .mockResolvedValueOnce({
        data: [{ ...mr(1, 1), source_project_id: null }],
        headers: new Headers(),
      });
    await expect(service.mergeRequestForBranch("1", "feature")).rejects.toThrow(
      "source project",
    );
    read
      .mockResolvedValueOnce({ data: [], headers: new Headers() })
      .mockResolvedValueOnce({
        data: [mr(2, 1)],
        headers: new Headers({ "x-next-page": "2" }),
      })
      .mockRejectedValueOnce(new Error("Page unavailable"));
    await expect(service.mergeRequestForBranch("1", "feature")).rejects.toThrow(
      "Page unavailable",
    );
  });

  test("reads only enabled managed project authored requests before enrichment and sorts pagination deterministically", async () => {
    const { service, read } = setup();
    read.mockImplementation(async ({ path, query }) => {
      expect(query).toMatchObject({ scope: "created_by_me", state: "opened" });
      return {
        data: path.startsWith("/projects/1/") ? [mr(1, 1)] : [mr(2, 2)],
        headers: new Headers({ "x-next-page": "" }),
      };
    });
    const first = await service.mergeRequests({
      scope: "MINE",
      projectScope: "MANAGED",
      state: "OPENED",
      perPage: 1,
    });
    expect(first).toMatchObject({ total: 2, nextPage: 2 });
    expect(first.items.map((request) => request.projectId)).toEqual(["1"]);
    const second = await service.mergeRequests({
      scope: "MINE",
      projectScope: "MANAGED",
      state: "OPENED",
      perPage: 1,
      page: 2,
    });
    expect(second.items.map((request) => request.projectId)).toEqual(["2"]);
    expect(
      read.mock.calls.every(([input]) =>
        /^\/projects\/[12]\/merge_requests$/.test(input.path),
      ),
    ).toBe(true);
  });

  test("deduplicates own MR and checked-out branch pipelines and uses the same relevant set for active counts", async () => {
    const { service, read } = setup();
    vi.mocked(service.projects).mockResolvedValue([
      { id: "1", enabled: true },
    ] as never);
    read.mockImplementation(async ({ path, query }) => {
      let data: unknown[] = [];
      if (path === "/projects/1/merge_requests") {
        expect(query).toMatchObject({ scope: "created_by_me", state: "all" });
        data = [mr(1, 7)];
      } else if (path.includes("/repository/branches/"))
        return {
          data: { default: false, protected: false } as never,
          headers: new Headers(),
        };
      else if (query?.status)
        data =
          query.status === "running"
            ? [pipeline(9, "main"), pipeline(8, "refs/merge-requests/7/head")]
            : [];
      else if (path === "/projects/1/pipelines")
        data = [
          pipeline(9, "main"),
          pipeline(8, "refs/merge-requests/7/head"),
          pipeline(7, "main"),
          pipeline(6, "feature", "success"),
        ];
      else if (path.includes("/repository/commits/sha-9/")) data = [mr(1, 7)];
      return { data, headers: new Headers({ "x-next-page": "" }) };
    });
    const page = await service.pipelines("1", 1, 25, { scope: "RELEVANT" });
    expect(page.items.map((item) => item.id)).toEqual(["9", "8", "6"]);
    expect(page.total).toBe(3);
    expect(page.totalIsExact).toBe(true);
    expect(await service.activePipelinesCount()).toBe(2);
    read.mockClear();
    const mine = await service.pipelines("1", 1, 25, {
      scope: "MINE",
      ref: "feature",
    });
    expect(mine.items.map((item) => item.id)).toEqual(["8"]);
    const withoutBranch = await service.pipelines("1", 1, 25, {
      scope: "MINE",
    });
    // A target-branch deployment qualifies only if GitLab links the commit to our MR.
    expect(withoutBranch.items.map((item) => item.id)).toEqual(["9", "8"]);
    expect(read.mock.calls.every(([input]) => input.force !== true)).toBe(true);
  });

  test("a shared SHA cannot make another MR's synthetic ref mine", async () => {
    const { service, read } = setup();
    vi.mocked(service.projects).mockResolvedValue([
      { id: "1", enabled: true },
    ] as never);
    const mine = { ...mr(1, 7), sha: "shared" };
    const other = {
      ...mr(1, 8),
      sha: "shared",
      source_branch: "other",
      author: { ...user, id: 8, username: "bob" },
    };
    const rows = [
      { ...pipeline(12, "refs/merge-requests/8/head"), sha: "shared" },
      { ...pipeline(11, "refs/merge-requests/7/merge"), sha: "shared" },
      { ...pipeline(10, "main"), sha: "shared" },
    ];
    read.mockImplementation(async ({ path, query }) => {
      let data: unknown[] = [];
      if (path === "/projects/1/merge_requests") data = [mine];
      if (path.endsWith("/commits/shared/merge_requests")) data = [mine, other];
      if (
        path === "/projects/1/pipelines" &&
        (!query?.status || query.status === "running")
      )
        data = rows;
      return { data, headers: new Headers({ "x-next-page": "" }) };
    });
    const page = await service.pipelines("1", 1, 25, {
      scope: "MINE",
      ref: "feature",
    });
    expect(page.items.map((item) => item.id)).toEqual(["11"]);
    expect(await service.activePipelinesCount("MINE")).toBe(2);
  });

  test.each([403, 404])(
    "ALL still shows managed pipelines when MR discovery returns %i",
    async (status) => {
      const { service, read } = setup();
      vi.mocked(service.projects).mockResolvedValue([
        { id: "1", enabled: true },
      ] as never);
      read.mockImplementation(async ({ path, query }) => {
        if (path === "/projects/1/merge_requests")
          throw new GitLabRequestError("MRs unavailable", status);
        return {
          data:
            !query?.status || query.status === "running"
              ? [pipeline(10, "main")]
              : [],
          headers: new Headers({ "x-next-page": "" }),
        };
      });
      const page = await service.pipelines("1", 1, 25, { scope: "ALL" });
      expect(page.items.map((item) => item.id)).toEqual(["10"]);
      expect(await service.activePipelinesCount("ALL")).toBe(1);
      await expect(
        service.pipelines("1", 1, 25, { scope: "MINE" }),
      ).rejects.toThrow("MRs unavailable");
    },
  );

  test("temporary fork discovery failures leave ALL rows visible and totals unconfirmed", async () => {
    const { service, read } = setup();
    read.mockImplementation(async ({ path }) => {
      if (path.endsWith("/merge_requests")) throw new Error("GitLab timed out");
      return {
        data: [pipeline(10, "main")],
        headers: new Headers({ "x-next-page": "" }),
      };
    });
    expect(await service.pipelines("1", 1, 25, { scope: "ALL" })).toMatchObject(
      {
        items: [{ id: "10" }],
        totalIsExact: false,
      },
    );
    await expect(service.activePipelinesCount("ALL")).rejects.toThrow(
      "GitLab timed out",
    );
  });

  test("ALL reads live pipeline pages even within the cache TTL", async () => {
    const { service, read } = setup();
    let status = "running";
    let cached: ReturnType<typeof pipeline> | undefined;
    read.mockImplementation(async ({ path, force }) => {
      const headers = new Headers({ "x-next-page": "" });
      if (path === "/projects/1/merge_requests") return { data: [], headers };
      if (!cached || force) cached = pipeline(10, "main", status);
      return { data: [cached], headers };
    });
    const list = () => service.pipelines("1", 1, 25, { scope: "ALL" });
    expect((await list()).items[0].status).toBe("RUNNING");
    status = "success";
    expect((await list()).items[0].status).toBe("SUCCESS");
  });

  test.each(["MINE", "RELEVANT"] as const)(
    "does not scan pipelines when %s has no own requests or checked-out branches",
    async (scope) => {
      const { service, read } = setup();
      database.codebase.findMany.mockResolvedValue([]);
      expect(await service.pipelines("1", 1, 25, { scope })).toMatchObject({
        items: [],
        total: 0,
        totalIsExact: true,
        nextPage: null,
      });
      expect(read.mock.calls.map(([input]) => input.path)).toEqual([
        "/projects/1/merge_requests",
      ]);
    },
  );

  test.each([403, 404])(
    "retains target MR pipelines when a historical source fork returns %s",
    async (status) => {
      const { service, read } = setup();
      const error = new GitLabRequestError("Fork is unavailable", status);
      const respond = async ({ path }: ReadInput) => {
        if (path === "/projects/2/pipelines") throw error;
        return {
          data:
            path === "/projects/1/merge_requests"
              ? [{ ...mr(1, 7), source_project_id: 2 }]
              : [pipeline(10, "refs/merge-requests/7/head")],
          headers: new Headers({ "x-next-page": "" }),
        };
      };
      read.mockImplementation(respond);
      const result = await service.pipelines("1", 1, 25, { scope: "MINE" });
      expect(result.items.map((item) => item.id)).toEqual(["10"]);
      expect(result.totalIsExact).toBe(true);
      read.mockImplementation(async (input) => {
        if (input.path === "/projects/1/pipelines") throw error;
        return respond(input);
      });
      await expect(
        service.pipelines("1", 1, 25, { scope: "RELEVANT" }),
      ).rejects.toThrow(error);
    },
  );

  test.each([
    ["MINE", 403],
    ["MINE", 404],
    ["RELEVANT", 403],
    ["RELEVANT", 404],
  ] as const)(
    "retains readable fork pipelines for %s when optional target CI returns %s",
    async (scope, status) => {
      const { service, read } = setup();
      database.codebase.findMany.mockResolvedValue([]);
      const own = { ...mr(1, 7), source_project_id: 2 };
      let error: Error = new GitLabRequestError(
        "Target CI is unavailable",
        status,
      );
      read.mockImplementation(async ({ path }) => {
        if (path === "/projects/1/pipelines") throw error;
        return {
          data:
            path === "/projects/2/pipelines"
              ? [{ ...pipeline(10, "feature"), project_id: 2 }]
              : [own],
          headers: new Headers({ "x-next-page": "" }),
        };
      });
      const result = await service.pipelines("1", 1, 25, { scope });
      expect(
        result.items.map((item) => `${item.projectId}:${item.id}`),
      ).toEqual(["2:10"]);
      expect(result).toMatchObject({
        total: 1,
        totalIsExact: true,
        nextPage: null,
      });
      error = new Error("Network connection failed");
      await expect(service.pipelines("1", 1, 25, { scope })).rejects.toThrow(
        error,
      );
    },
  );

  test("retains old branch and fork MR pipelines omitted by commit associations without scanning unrelated MR histories", async () => {
    const { service, read } = setup();
    read.mockImplementation(async ({ path, query }) => {
      let data: unknown[] = [];
      let next = "";
      if (path === "/projects/1/merge_requests")
        data = [
          { ...mr(1, 8), source_project_id: 2, state: "closed" },
          { ...mr(1, 9), source_branch: "another-branch" },
        ];
      else if (path === "/projects/2/pipelines")
        data = [
          { ...pipeline(40, "feature"), project_id: 2 },
          {
            ...pipeline(39, "refs/merge-requests/8/head"),
            project_id: 2,
            source: "merge_request_event",
          },
        ];
      else if (path === "/projects/1/merge_requests/8/pipelines") {
        data =
          query?.page === 1
            ? [pipeline(100, "feature")]
            : [pipeline(40, "feature"), pipeline(39, "feature")];
        next = query?.page === 1 ? "2" : "";
      }
      return { data, headers: new Headers({ "x-next-page": next }) };
    });
    const page = await service.pipelines("1", 1, 25, {
      scope: "MINE",
      ref: "feature",
    });
    expect(page.items.map((item) => `${item.projectId}:${item.id}`)).toEqual([
      "2:40",
      "2:39",
    ]);
    expect(page).toMatchObject({
      total: 2,
      totalIsExact: true,
      nextPage: null,
    });
    expect(
      read.mock.calls.some(([input]) =>
        input.path.includes("/merge_requests/9/pipelines"),
      ),
    ).toBe(false);
    expect(read.mock.calls.every(([input]) => input.force !== true)).toBe(true);
  });

  test("bounds the first pipeline page independently of historical MR count and retains cache reads", async () => {
    const { service, read } = setup();
    read.mockImplementation(async ({ path, query }) => {
      const page = Number(query?.page ?? 1);
      const start = (page - 1) * 100;
      return {
        data: Array.from({ length: 100 }, (_, index) =>
          path.endsWith("/merge_requests")
            ? mr(1, start + index + 1)
            : pipeline(500 - start - index, "refs/merge-requests/1/head"),
        ),
        headers: new Headers({
          "x-next-page": page < 5 ? String(page + 1) : "",
        }),
      };
    });
    const first = await service.pipelines("1", 1, 25, { scope: "MINE" });
    expect(first.items.map((item) => item.id)).toEqual(
      Array.from({ length: 25 }, (_, index) => String(500 - index)),
    );
    expect(first).toMatchObject({
      total: 26,
      totalIsExact: false,
      nextPage: 2,
    });
    expect(read).toHaveBeenCalledTimes(6);
    expect(
      read.mock.calls.filter(
        ([input]) => input.operation === "GitLabScopedPipelines",
      ),
    ).toHaveLength(1);
    expect(read.mock.calls.every(([input]) => input.force !== true)).toBe(true);
    read.mockClear();
    const second = await service.pipelines("1", 2, 25, { scope: "MINE" });
    expect(second.items.map((item) => item.id)).toEqual(
      Array.from({ length: 25 }, (_, index) => String(475 - index)),
    );
    expect(
      read.mock.calls.filter(
        ([input]) => input.operation === "GitLabScopedPipelines",
      ),
    ).toHaveLength(1);
    expect(read.mock.calls.every(([input]) => input.force !== true)).toBe(true);
    const last = await service.pipelines("1", 20, 25, { scope: "MINE" });
    expect(last).toMatchObject({
      total: 500,
      totalIsExact: true,
      nextPage: null,
    });
    expect(last.items.map((item) => item.id)).toEqual(
      Array.from({ length: 25 }, (_, index) => String(25 - index)),
    );
  });

  test("checks sparse pages against authored commit and pipeline history, then verifies SHA hits per project", async () => {
    const { service, read } = setup();
    const own = {
      ...mr(1, 7),
      state: "merged",
      source_project_id: 2,
      sha: "sha-9",
      squash_commit_sha: "sha-8",
      merge_commit_sha: "sha-7",
      head_pipeline: pipeline(6, "feature"),
    };
    const forkRun = { ...pipeline(3, "feature", "failed"), project_id: 2 };
    const rows = [
      ...Array.from({ length: 10000 }, (_, i) =>
        pipeline(10010 - i, "main", "success"),
      ),
      pipeline(10, "main", "running"),
      ...[9, 8, 7, 6, 5, 4].map((id) => pipeline(id, "main", "success")),
      pipeline(1, "refs/merge-requests/7/merge"),
    ];
    read.mockImplementation(async ({ path, query }) => {
      const page = Number(query?.page ?? 1);
      let data: unknown[] = [];
      let next = "";
      if (path === "/projects/1/merge_requests") data = [own];
      else if (path === "/projects/1/pipelines") {
        data = rows.slice((page - 1) * 100, page * 100);
        if (rows.length > page * 100) next = String(page + 1);
      } else if (path === "/projects/2/pipelines")
        data = [
          forkRun,
          { ...pipeline(2, "other", "failed"), project_id: 2, sha: "sha-7" },
        ];
      else if (path === "/projects/1/merge_requests/7/commits") {
        data = [{ id: page === 1 ? own.sha : "sha-5" }];
        if (page === 1) next = "2";
      } else if (path === "/projects/1/merge_requests/7/pipelines") {
        data = page === 1 ? [pipeline(4, "feature")] : [forkRun];
        if (page === 1) next = "2";
      } else if (
        /^\/projects\/1\/repository\/commits\/sha-(?:[4-9]|10)\//.test(path)
      )
        data = [own];
      return { data, headers: new Headers({ "x-next-page": next }) };
    });
    const page = await service.pipelines("1", 1, 25, { scope: "MINE" });
    expect(page.items.map((row) => `${row.projectId}:${row.id}`)).toEqual([
      "1:10",
      "1:9",
      "1:8",
      "1:7",
      "1:6",
      "1:5",
      "1:4",
      "2:3",
      "1:1",
    ]);
    expect(page).toMatchObject({ totalIsExact: true, nextPage: null });
    expect(
      read.mock.calls.filter(
        ([{ operation }]) => operation === "GitLabPipelineMergeRequests",
      ).length,
    ).toBeLessThan(32);
    expect(read.mock.calls.length).toBeLessThan(140);
  });

  test.each(["missing", "stale", "unavailable", "partial history"])(
    "falls back to commit associations when the sparse history is %s",
    async (failure) => {
      const { service, read } = setup();
      const own = mr(1, 7);
      read.mockImplementation(async ({ path }) => {
        let data: unknown[] = [];
        if (
          path === "/projects/1/merge_requests" ||
          path.endsWith("/sha-1/merge_requests")
        )
          data = [own];
        else if (path === "/projects/1/pipelines")
          data = Array.from({ length: 35 }, (_, i) =>
            pipeline(35 - i, "main", "success"),
          );
        else if (path.endsWith("/commits")) {
          if (failure === "unavailable")
            throw new GitLabRequestError("Blocked", 403);
          if (failure !== "missing")
            data = [{ id: failure === "stale" ? "old" : own.sha }];
        } else if (path.endsWith("/pipelines")) data = [{ id: 20 }];
        return { data, headers: new Headers({ "x-next-page": "" }) };
      });
      const page = await service.pipelines("1", 1, 25, { scope: "MINE" });
      expect(page.items.map((row) => row.id)).toEqual(["1"]);
      expect(
        read.mock.calls.some(([{ path }]) => path.endsWith("/commits")),
      ).toBe(true);
    },
  );

  test("checks every active SHA directly even in a sparse project", async () => {
    const { service, read } = setup();
    vi.mocked(service.projects).mockResolvedValue([
      { id: "1", enabled: true },
    ] as never);
    read.mockImplementation(async ({ path, query }) => {
      let data: unknown[] = [];
      if (
        path === "/projects/1/merge_requests" ||
        path.endsWith("/sha-1/merge_requests")
      )
        data = [mr(1, 7)];
      else if (query?.status === "running")
        data = Array.from({ length: 35 }, (_, i) => pipeline(35 - i, "main"));
      return { data, headers: new Headers({ "x-next-page": "" }) };
    });
    expect(await service.activePipelinesCount("MINE")).toBe(1);
    expect(
      read.mock.calls.some(([{ path }]) => path.endsWith("/commits")),
    ).toBe(false);
  });

  test("merges sparse target and fork pipeline pages while preserving filters and historical MR membership", async () => {
    const { service, read } = setup();
    const own = [
      mr(1, 7),
      { ...mr(1, 8), source_project_id: 2, state: "closed" },
    ];
    const row = (id: number, ref: string, project = 1) => ({
      ...pipeline(id, ref, "failed"),
      project_id: project,
      source: "merge_request_event",
    });
    read.mockImplementation(async ({ path, query }) => {
      let data: unknown[] = [];
      let next = "";
      if (path === "/projects/1/merge_requests") data = own;
      else if (path.endsWith("/pipelines")) {
        expect(query).toMatchObject({
          order_by: "id",
          sort: "desc",
          status: "failed",
          source: "merge_request_event",
        });
        if (path === "/projects/1/pipelines") {
          data =
            query?.page === 1
              ? [row(12, "someone-else"), row(10, "refs/merge-requests/7/head")]
              : [row(8, "refs/merge-requests/7/merge"), row(6, "someone-else")];
          next = query?.page === 1 ? "2" : "";
        } else
          data = [
            row(11, "feature", 2),
            row(9, "feature", 2),
            row(7, "feature", 2),
          ];
      } else if (path.includes("/repository/commits/sha-")) {
        const id = Number(/sha-(\d+)/.exec(path)![1]);
        data = [11, 9, 7].includes(id) ? [own[1]] : [];
      }
      return { data, headers: new Headers({ "x-next-page": next }) };
    });
    const filters = {
      scope: "MINE" as const,
      ref: "feature",
      status: "FAILED" as const,
      source: "merge_request_event",
    };
    const first = await service.pipelines("1", 1, 2, filters);
    expect(first.items.map((item) => `${item.projectId}:${item.id}`)).toEqual([
      "2:11",
      "1:10",
    ]);
    expect(first).toMatchObject({ total: 3, totalIsExact: false, nextPage: 2 });
    const second = await service.pipelines("1", 2, 2, filters);
    expect(second.items.map((item) => `${item.projectId}:${item.id}`)).toEqual([
      "2:9",
      "1:8",
    ]);
    const last = await service.pipelines("1", 3, 2, filters);
    expect(last.items.map((item) => `${item.projectId}:${item.id}`)).toEqual([
      "2:7",
    ]);
    expect(last).toMatchObject({
      total: 5,
      totalIsExact: true,
      nextPage: null,
    });
    expect(
      read.mock.calls.every(
        ([input]) => !/\/merge_requests\/\d+\/pipelines$/.test(input.path),
      ),
    ).toBe(true);
  });
  test("matches authored requests in every state and adds only eligible checkouts", async () => {
    const { service, read } = setup();
    vi.mocked(service.projects).mockResolvedValue([
      { id: "1", enabled: true },
      { id: "2", enabled: false },
    ] as never);
    database.codebase.findMany.mockResolvedValue([
      {
        branch: "main",
        worktrees: [{ branch: "test/ci" }, { branch: "release" }],
      },
    ]);
    const rows = [
      pipeline(5, "main"),
      pipeline(4, "test/ci"),
      pipeline(3, "release"),
      pipeline(2, "other"),
      pipeline(1, "main", "success"),
    ];
    read.mockImplementation(async ({ path, query }) => {
      const headers = new Headers({ "x-next-page": "" });
      if (path.endsWith("/repository/branches/main"))
        throw new Error("Default branch must not need a protection lookup");
      if (path.includes("/repository/branches/"))
        return {
          data: {
            default: false,
            protected: path.endsWith("/release"),
          } as never,
          headers,
        };
      if (path === "/projects/1/pipelines")
        return {
          data: rows.filter(
            (row) => !query?.status || row.status === query.status,
          ),
          headers,
        };
      if (
        path === "/projects/1/merge_requests" ||
        path.endsWith("/sha-5/merge_requests")
      )
        return { data: [{ ...mr(1, 7), state: "merged" }], headers };
      return { data: [], headers };
    });
    for (const [scope, expected] of [
      ["MINE", ["5"]],
      ["RELEVANT", ["5", "4"]],
      ["ALL", ["5", "4", "3", "2"]],
    ] as const) {
      expect(await service.activePipelinesCount(scope)).toBe(expected.length);
      const page = await service.pipelines("1", 1, 25, {
        scope,
        statuses: ["RUNNING"],
      });
      expect(page.items.map((item) => item.id)).toEqual(expected);
    }
    expect(
      read.mock.calls.some(([{ path }]) =>
        path.endsWith("/branches/test%2Fci"),
      ),
    ).toBe(true);
    expect(
      read.mock.calls.some(([{ path }]) => path.startsWith("/projects/2/")),
    ).toBe(false);
  });

  test("keeps incomplete checkout checks distinct from protected branches", async () => {
    const { service, read } = setup();
    vi.mocked(service.projects).mockResolvedValue([
      { id: "1", enabled: true },
    ] as never);
    read.mockImplementation(async ({ path, query }) => {
      if (path.includes("/repository/branches/"))
        throw new Error("Branch protection unavailable");
      return {
        data: query?.status === "running" ? [pipeline(9, "feature")] : [],
        headers: new Headers(),
      };
    });
    await expect(service.activePipelinesCount("RELEVANT")).rejects.toThrow(
      "Branch protection unavailable",
    );
    expect(await service.activePipelinesCount("MINE")).toBe(0);
    expect(await service.activePipelinesCount("ALL")).toBe(1);
  });

  test.each([25, 50, 100, 150, 200])(
    "merges and deduplicates statuses before paging %i items",
    async (size) => {
      const { service, read } = setup();
      const rows = Array.from({ length: 403 }, (_, index) =>
        pipeline(
          403 - index,
          "refs/merge-requests/7/head",
          index % 2 ? "running" : "failed",
        ),
      );
      read.mockImplementation(async ({ path, query }) => {
        if (path.endsWith("/merge_requests"))
          return { data: [mr(1, 7)], headers: new Headers() };
        expect(query?.per_page).toBeLessThanOrEqual(100);
        expect(path).toBe("/projects/1/pipelines");
        expect(query?.source).toBe("push");
        const records = rows.filter((row) => row.status === query?.status);
        if (query?.status === "running") records.unshift(rows[0]);
        const start = (Number(query?.page) - 1) * 100;
        return {
          data: records.slice(start, start + 100),
          headers: new Headers(),
        };
      });
      for (const scope of ["MINE", "ALL"] as const) {
        const result = await service.pipelines("1", 2, size, {
          scope,
          statuses: ["FAILED", "RUNNING", "FAILED"],
          source: "push",
        });
        expect(result.items.map((item) => item.id)).toEqual(
          rows.slice(size, 2 * size).map((item) => String(item.id)),
        );
        expect(result).toMatchObject({
          nextPage: 3,
          perPage: size,
          page: 2,
          totalIsExact: false,
        });
      }
    },
  );

  test("retains linked fork runs in ALL without adding other work in the fork", async () => {
    const { service, read } = setup();
    vi.mocked(service.projects).mockResolvedValue([
      { id: "1", enabled: true },
    ] as never);
    const authored = { ...mr(1, 23), state: "closed", source_project_id: 2 };
    read.mockImplementation(async ({ path, query }) => {
      const headers = new Headers({ "x-next-page": "" });
      if (
        path === "/projects/1/merge_requests" ||
        path.endsWith("/sha-5/merge_requests")
      )
        return { data: [authored], headers };
      if (query?.status && query.status !== "running")
        return { data: [], headers };
      if (path === "/projects/2/pipelines")
        return {
          data: [
            { ...pipeline(5, "feature"), project_id: 2 },
            { ...pipeline(4, "stranger"), project_id: 2 },
          ],
          headers,
        };
      if (path === "/projects/1/pipelines")
        return { data: [pipeline(3, "feature")], headers };
      return { data: [], headers };
    });
    for (const [scope, expected] of [
      ["MINE", ["2:5"]],
      ["ALL", ["2:5", "1:3"]],
    ] as const) {
      const page = await service.pipelines("1", 1, 25, { scope });
      expect(page.items.map((row) => `${row.projectId}:${row.id}`)).toEqual(
        expected,
      );
      expect(await service.activePipelinesCount(scope)).toEqual(
        expected.length,
      );
    }
  });

  test("includes an authored run despite a branch protection outage", async () => {
    const { service, read } = setup();
    vi.mocked(service.projects).mockResolvedValue([
      { id: "1", enabled: true },
    ] as never);
    read.mockImplementation(async ({ path, query }) => {
      if (path.includes("/repository/branches/"))
        throw new Error("Branch protection unavailable");
      return {
        data: path.endsWith("/merge_requests")
          ? [mr(1, 17)]
          : !query?.status || query.status === "running"
            ? [pipeline(9, "feature")]
            : [],
        headers: new Headers(),
      };
    });
    expect(await service.activePipelinesCount("RELEVANT")).toBe(1);
    expect(
      (await service.pipelines("1", 1, 25, { scope: "RELEVANT" })).items,
    ).toHaveLength(1);
  });

  test("counts relevant active pipelines beyond 100 when provider pagination headers are absent", async () => {
    const { service, read } = setup();
    vi.mocked(service.projects).mockResolvedValue([
      { id: "1", enabled: true },
    ] as never);
    read.mockImplementation(async ({ path, query }) => {
      let data: unknown[] = [];
      if (path.includes("/repository/branches/"))
        return {
          data: { default: false, protected: false } as never,
          headers: new Headers(),
        };
      if (path.endsWith("/pipelines") && query?.status === "running") {
        data =
          query.page === 1
            ? Array.from({ length: 100 }, (_, id) => pipeline(id, "feature"))
            : [pipeline(100, "feature"), pipeline(101, "feature")];
      }
      return { data, headers: new Headers() };
    });
    expect(await service.activePipelinesCount()).toBe(102);
    expect(
      read.mock.calls
        .filter(([input]) => input.query?.status === "running")
        .map(([input]) => input.query?.page),
    ).toEqual([1, 2]);
  });
});
