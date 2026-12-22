import { beforeEach, expect, test, vi } from "vitest";
import { CREDENTIALS } from "@/services/credentials";
import { withCredentialMutationLocks } from "@/services/credentials/mutation-locks";

const configuration = vi.hoisted(() => ({
  ttl: 300,
  override: null as number | null,
}));
const overrides = vi.hoisted(() => ({ upsert: vi.fn() }));
const cache = vi.hoisted(() => ({
  findUnique: vi.fn(),
  upsert: vi.fn(),
  deleteMany: vi.fn(),
}));
vi.mock("@/data/prisma-client", () => ({
  getPrismaClient: async () => ({
    gitLabRestCacheEntry: cache,
    gitLabSettings: {
      upsert: vi.fn(async () => ({ cacheTtlSeconds: configuration.ttl })),
    },
    gitLabRestCacheTtlOverride: {
      upsert: overrides.upsert,
      findUnique: vi.fn(async () =>
        configuration.override === null
          ? null
          : { ttlSeconds: configuration.override },
      ),
    },
    reviewerDirectorySnapshot: { deleteMany: vi.fn() },
  }),
}));

import { GitLabService } from "./gitlab.service";
import type { GitLabPipelineView } from "./types";

type ResponseView = {
  data: unknown;
  status: number;
  headers: Headers;
  endpoint: string;
  rateLimit: { limit: null; remaining: null; resetAt: null; requestId: null };
};
type RequestInput = {
  path: string;
  operation: string;
  source: "PIPELINES_PAGE";
  force?: boolean;
  allowStaleOnError?: boolean;
  maxAgeSeconds?: number;
};
type ServiceInternals = {
  allActivePipelinesCount(): Promise<number>;
  getSettings(): Promise<{ configured: boolean }>;
  projects(): Promise<Array<{ id: string }>>;
  get(input: RequestInput): Promise<ResponseView>;
  connection(): Promise<{ baseUrl: string; token: string }>;
  ttl(operation: string): Promise<number>;
  fetchRaw(input: unknown): Promise<ResponseView>;
  logCall(input: unknown): Promise<void>;
  recordRateLimit(input: unknown): Promise<void>;
  clearCache(): Promise<boolean>;
  enrichPipelines(
    projectId: string,
    pipelines: GitLabPipelineView[],
  ): Promise<GitLabPipelineView[]>;
  pipelineMergeRequests(projectId: string, sha: string): Promise<[]>;
  pipelineWorktrees(): Promise<
    Map<string, { id: string; highlightColor: string | null }>
  >;
};
const request: RequestInput = {
  path: "/projects/1/pipelines",
  operation: "GitLabPipelines",
  source: "PIPELINES_PAGE",
};
const response = (data: unknown = [{ id: 1 }]): ResponseView => ({
  data,
  status: 200,
  headers: new Headers({ "x-next-page": "2" }),
  endpoint: "https://gitlab.example/api/v4/projects/1/pipelines",
  rateLimit: { limit: null, remaining: null, resetAt: null, requestId: null },
});
function service() {
  const instance = new GitLabService() as unknown as ServiceInternals;
  vi.spyOn(instance, "connection").mockResolvedValue({
    baseUrl: "https://gitlab.example",
    token: "test-token",
  });
  vi.spyOn(instance, "ttl").mockResolvedValue(1);
  vi.spyOn(instance, "logCall").mockResolvedValue();
  vi.spyOn(instance, "recordRateLimit").mockResolvedValue();
  return instance;
}

beforeEach(() => {
  vi.clearAllMocks();
  cache.findUnique.mockResolvedValue(null);
  cache.upsert.mockResolvedValue({});
  cache.deleteMany.mockResolvedValue({ count: 0 });
});

test("rereads the GitLab host and token together when credentials rotate mid-lookup", async () => {
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let version = "old";
  const credentials = {
    getJson: vi.fn(async () => ({ baseUrl: `https://${version}.example` })),
    getText: vi.fn(async () => {
      started.resolve();
      await resume.promise;
      return `${version}-token`;
    }),
  };
  const instance = new GitLabService(
    credentials as never,
  ) as unknown as ServiceInternals;
  const connection = instance.connection();
  await started.promise;
  await withCredentialMutationLocks(
    [CREDENTIALS.gitlabConnectionSettings.id, CREDENTIALS.gitlabAccessToken.id],
    async () => {
      version = "new";
    },
  );
  resume.resolve();
  await expect(connection).resolves.toEqual({
    baseUrl: "https://new.example",
    token: "new-token",
  });
  expect(credentials.getJson).toHaveBeenCalledTimes(2);
  expect(credentials.getText).toHaveBeenCalledTimes(2);
});

test("stops before sending a token if the GitLab host changes on both attempts", async () => {
  const credentials = {
    getJson: vi.fn(async () => ({ baseUrl: "https://gitlab.example" })),
    getText: vi.fn(async () => {
      await withCredentialMutationLocks(
        [CREDENTIALS.gitlabConnectionSettings.id],
        async () => {},
      );
      return "test-token";
    }),
  };
  const instance = new GitLabService(
    credentials as never,
  ) as unknown as ServiceInternals;
  const upstream = vi.spyOn(instance, "fetchRaw").mockResolvedValue(response());
  await expect(instance.get(request)).rejects.toThrow(
    "Connection credentials changed during lookup",
  );
  expect(credentials.getText).toHaveBeenCalledTimes(2);
  expect(upstream).not.toHaveBeenCalled();
});

test("coalesces concurrent cache misses, preserves page headers, and does not cache settled promises", async () => {
  const instance = service();
  const gate = Promise.withResolvers<ResponseView>();
  const upstream = vi
    .spyOn(instance, "fetchRaw")
    .mockReturnValueOnce(gate.promise)
    .mockResolvedValue(response());
  const first = instance.get(request);
  const second = instance.get(request);
  await vi.waitFor(() => expect(upstream).toHaveBeenCalledOnce());
  gate.resolve(response());
  const values = await Promise.all([first, second]);
  expect(values.map((value) => value.headers.get("x-next-page"))).toEqual([
    "2",
    "2",
  ]);
  expect(cache.upsert).toHaveBeenCalledOnce();
  expect(instance.logCall).toHaveBeenCalledOnce();
  await instance.get(request);
  expect(upstream).toHaveBeenCalledTimes(2);
});

test("sidebar pipeline counts reuse the configured cache until expiry and after clearing fetch fresh totals", async () => {
  const instance = service();
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const entries = new Map<string, unknown>();
  cache.findUnique.mockImplementation(
    async ({ where }) => entries.get(where.cacheKey) ?? null,
  );
  cache.upsert.mockImplementation(async ({ where, create }) => {
    const entry = { ...create, fetchedAt: new Date(Date.now()) };
    entries.set(where.cacheKey, entry);
    return entry;
  });
  cache.deleteMany.mockImplementation(async () => {
    entries.clear();
    return { count: 7 };
  });
  vi.spyOn(instance, "getSettings").mockResolvedValue({ configured: true });
  vi.spyOn(instance, "projects").mockResolvedValue([{ id: "1" }]);
  vi.mocked(instance.ttl).mockResolvedValue(300);
  const upstream = vi
    .spyOn(instance, "fetchRaw")
    .mockImplementation(async () => ({
      ...response([]),
      headers: new Headers({ "x-total": "5" }),
    }));
  try {
    expect(await instance.allActivePipelinesCount()).toBe(35);
    clock.mockReturnValue(now + 60_000);
    expect(await instance.allActivePipelinesCount()).toBe(35);
    expect(upstream).toHaveBeenCalledTimes(7);
    clock.mockReturnValue(now + 300_000);
    expect(await instance.allActivePipelinesCount()).toBe(35);
    expect(upstream).toHaveBeenCalledTimes(14);
    await instance.clearCache();
    await instance.allActivePipelinesCount();
    expect(upstream).toHaveBeenCalledTimes(21);
  } finally {
    vi.restoreAllMocks();
  }
});

test("separates credential scopes and prevents invalidated replies from repopulating cache", async () => {
  const instance = service();
  const gates = Array.from({ length: 3 }, () =>
    Promise.withResolvers<ResponseView>(),
  );
  const upstream = vi
    .spyOn(instance, "fetchRaw")
    .mockImplementationOnce(() => gates[0].promise)
    .mockImplementationOnce(() => gates[1].promise)
    .mockImplementationOnce(() => gates[2].promise);
  const first = instance.get(request);
  await vi.waitFor(() => expect(upstream).toHaveBeenCalledOnce());
  vi.mocked(instance.connection).mockResolvedValue({
    baseUrl: "https://gitlab.example",
    token: "replacement-test-token",
  });
  const second = instance.get(request);
  await vi.waitFor(() => expect(upstream).toHaveBeenCalledTimes(2));
  await instance.clearCache();
  const third = instance.get(request);
  await vi.waitFor(() => expect(upstream).toHaveBeenCalledTimes(3));
  gates[0].resolve(response([{ id: "old-credential" }]));
  gates[1].resolve(response([{ id: "before-invalidation" }]));
  await Promise.all([first, second]);
  expect(cache.upsert).not.toHaveBeenCalled();
  const fourth = instance.get(request);
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(upstream).toHaveBeenCalledTimes(3);
  gates[2].resolve(response([{ id: "current" }]));
  await Promise.all([third, fourth]);
  expect(cache.upsert).toHaveBeenCalledOnce();
  expect(cache.upsert.mock.calls[0][0].create.responseJson).toBe(
    '[{"id":"current"}]',
  );
});

test("preserves each caller's stale-on-error policy and retries failed flights", async () => {
  cache.findUnique.mockResolvedValue({
    fetchedAt: new Date(0),
    responseJson: '[{"id":"stale"}]',
    responseHeadersJson: '{"x-next-page":"3"}',
  });
  const instance = service();
  const gate = Promise.withResolvers<ResponseView>();
  const upstream = vi
    .spyOn(instance, "fetchRaw")
    .mockReturnValueOnce(gate.promise)
    .mockResolvedValue(response());
  const outcomes = Promise.allSettled([
    instance.get(request),
    instance.get({ ...request, allowStaleOnError: false }),
  ]);
  await vi.waitFor(() => expect(upstream).toHaveBeenCalledOnce());
  gate.reject(new Error("upstream unavailable"));
  const [stale, strict] = await outcomes;
  expect(stale).toMatchObject({
    status: "fulfilled",
    value: { data: [{ id: "stale" }] },
  });
  expect(strict).toMatchObject({
    status: "rejected",
    reason: new Error("upstream unavailable"),
  });
  expect(instance.logCall).toHaveBeenCalledWith(
    expect.objectContaining({ servedStale: true }),
  );
  await instance.get(request);
  expect(upstream).toHaveBeenCalledTimes(2);
});

test("keeps valid cache hits local and lets forced reads refresh upstream", async () => {
  cache.findUnique.mockResolvedValue({
    fetchedAt: new Date(),
    responseJson: '[{"id":"cached"}]',
    responseHeadersJson: '{"x-next-page":"3"}',
  });
  const instance = service();
  vi.mocked(instance.ttl).mockResolvedValue(60);
  const upstream = vi.spyOn(instance, "fetchRaw").mockResolvedValue(response());
  expect((await instance.get(request)).data).toEqual([{ id: "cached" }]);
  expect(upstream).not.toHaveBeenCalled();
  expect((await instance.get({ ...request, force: true })).data).toEqual([
    { id: 1 },
  ]);
  expect(upstream).toHaveBeenCalledOnce();
});

test("caps worktree pipeline caching at 30 seconds while respecting shorter TTLs", async () => {
  const now = Date.now();
  const instance = service();
  vi.mocked(instance.ttl).mockResolvedValue(300);
  cache.findUnique.mockResolvedValue({
    fetchedAt: new Date(now - 29_000),
    responseJson: "[]",
  });
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const upstream = vi.spyOn(instance, "fetchRaw").mockResolvedValue(response());
  try {
    await instance.get({ ...request, maxAgeSeconds: 30 });
    expect(upstream).not.toHaveBeenCalled();
    clock.mockReturnValue(now + 2_000);
    await instance.get({ ...request, maxAgeSeconds: 30 });
    expect(upstream).toHaveBeenCalledOnce();
    vi.mocked(instance.ttl).mockResolvedValue(5);
    clock.mockReturnValue(now);
    await instance.get({ ...request, maxAgeSeconds: 30 });
    expect(upstream).toHaveBeenCalledTimes(2);
  } finally {
    clock.mockRestore();
  }
});

test("GitLab read deadlines cover slow response bodies and do not change mutation signals", async () => {
  const controller = new AbortController();
  const deadline = vi
    .spyOn(AbortSignal, "timeout")
    .mockReturnValue(controller.signal);
  const fetch = vi.fn(async (_url: unknown, init: RequestInit) => ({
    status: 200,
    ok: true,
    headers: new Headers(),
    text: () =>
      init.signal
        ? new Promise((_resolve, reject) =>
            init.signal!.addEventListener(
              "abort",
              () => reject(init.signal!.reason),
              { once: true },
            ),
          )
        : Promise.resolve("{}"),
  }));
  vi.stubGlobal("fetch", fetch);
  try {
    const instance = service();
    const pending = instance.fetchRaw({
      baseUrl: "https://gitlab.example",
      token: "test-token",
      path: "/projects/1/pipelines",
    });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    expect(deadline).toHaveBeenCalledWith(30_000);
    const outcome = expect(pending).rejects.toThrow("timed out");
    controller.abort(new Error("GitLab read timed out"));
    await outcome;
    deadline.mockClear();
    await instance.fetchRaw({
      baseUrl: "https://gitlab.example",
      token: "test-token",
      path: "/projects/1/pipelines/2/retry",
      method: "POST",
    });
    expect(deadline).not.toHaveBeenCalled();
    expect(fetch.mock.calls[1]?.[1].signal).toBeUndefined();
  } finally {
    deadline.mockRestore();
    vi.unstubAllGlobals();
  }
});

test("explicit comments refresh replaces a cached system-only page with new human comments", async () => {
  const instance = service();
  const publicService = instance as unknown as GitLabService;
  const author = {
    id: 7,
    username: "alex",
    name: "Alex",
    web_url: "https://gitlab.example/alex",
  };
  vi.spyOn(publicService, "getSettings").mockResolvedValue({
    viewer: author,
  } as never);
  vi.spyOn(publicService, "projects").mockResolvedValue([]);
  vi.mocked(instance.ttl).mockResolvedValue(300);
  const entries = new Map<string, { responseJson: string; fetchedAt: Date }>();
  cache.findUnique.mockImplementation(
    async ({ where }) => entries.get(where.cacheKey) ?? null,
  );
  cache.upsert.mockImplementation(async ({ create }) => {
    entries.set(create.cacheKey, create);
    return create;
  });
  const mr = {
    id: 2,
    iid: 2,
    project_id: 21,
    title: "Test merge request",
    state: "opened",
    web_url: "https://gitlab.example/team/app/-/merge_requests/2",
    author,
    source_branch: "test",
    target_branch: "main",
    sha: "abc",
    created_at: "2026-09-29T04:40:00Z",
    updated_at: "2026-09-29T04:48:00Z",
  };
  const note = (id: number, body: string, system: boolean) => ({
    id: String(id),
    individual_note: true,
    notes: [
      {
        id,
        body,
        system,
        author,
        resolvable: false,
        created_at: `2026-09-29T04:${48 + id}:00Z`,
        updated_at: "2026-09-29T04:49:00Z",
      },
    ],
  });
  let discussions = [note(0, "Added a commit", true)];
  const upstream = vi
    .spyOn(instance, "fetchRaw")
    .mockImplementation(async (input) => ({
      ...response(
        (input as { path: string }).path.endsWith("/discussions")
          ? discussions
          : mr,
      ),
      headers: new Headers(),
    }));
  const selection = { projectId: "21", iid: 2 };
  expect((await publicService.comments(selection)).threads).toHaveLength(0);
  expect(upstream).toHaveBeenCalledTimes(2);
  discussions = [
    ...discussions,
    note(1, "First human comment", false),
    note(2, "Second human comment", false),
  ];
  expect((await publicService.comments(selection)).threads).toHaveLength(0);
  expect(upstream).toHaveBeenCalledTimes(2);
  const refreshed = await publicService.comments({
    ...selection,
    refresh: true,
  });
  expect(
    refreshed.threads.flatMap((thread) =>
      thread.discussion.notes.map((item) => item.body),
    ),
  ).toEqual(
    expect.arrayContaining(["First human comment", "Second human comment"]),
  );
  expect(refreshed.threads).toHaveLength(2);
  expect(upstream).toHaveBeenCalledTimes(4);
  expect((await publicService.comments(selection)).threads).toHaveLength(2);
  expect(upstream).toHaveBeenCalledTimes(4);
});

test("project invalidation also expires global merge-request discovery", async () => {
  const instance = service() as ServiceInternals & {
    invalidateCache(projectId: string): Promise<void>;
  };
  await instance.invalidateCache("21");
  expect(cache.deleteMany).toHaveBeenCalledWith({
    where: {
      AND: [
        {
          OR: [
            { endpoint: { contains: "/projects/21/" } },
            {
              operation: {
                in: [
                  "GitLabMergeRequests",
                  "GitLabCommentMergeRequests",
                  "GitLabWorktreeMergeRequests",
                ],
              },
              endpoint: { contains: "/api/v4/merge_requests?" },
            },
          ],
        },
        { operation: { not: "GitLabReviewerDirectory" } },
      ],
    },
  });
});

test("deduplicates GitLab enrichment SHAs and caps parallel associations while preserving order", async () => {
  const instance = service();
  const gates = new Map(
    Array.from({ length: 7 }, (_, index) => [
      `sha-${index}`,
      Promise.withResolvers<[]>(),
    ]),
  );
  let active = 0;
  let peak = 0;
  const associations = vi
    .spyOn(instance, "pipelineMergeRequests")
    .mockImplementation(async (_projectId, sha) => {
      peak = Math.max(peak, ++active);
      const value = await gates.get(sha)!.promise;
      active -= 1;
      return value;
    });
  vi.spyOn(instance, "pipelineWorktrees").mockResolvedValue(new Map());
  const pipelines = [...gates.keys(), "sha-0"].map((sha, index) => ({
    id: String(index),
    sha,
    ref: "main",
    source: "push",
  })) as GitLabPipelineView[];
  const result = instance.enrichPipelines("1", pipelines);
  expect(associations).toHaveBeenCalledTimes(4);
  for (const gate of gates.values()) gate.resolve([]);
  expect((await result).map((pipeline) => pipeline.id)).toEqual(
    pipelines.map((pipeline) => pipeline.id),
  );
  expect(associations).toHaveBeenCalledTimes(7);
  expect(peak).toBe(4);
});

test("zero effective TTL disables cache reads, writes and stale fallback", async () => {
  const instance = service();
  vi.mocked(instance.ttl).mockResolvedValue(0);
  const upstream = vi.spyOn(instance, "fetchRaw").mockResolvedValue(response());
  cache.findUnique.mockResolvedValue({
    responseJson: "[]",
    fetchedAt: new Date(),
  });
  await instance.get(request);
  expect(cache.findUnique).not.toHaveBeenCalled();
  expect(cache.upsert).not.toHaveBeenCalled();
  upstream.mockRejectedValueOnce(new Error("offline"));
  await expect(instance.get(request)).rejects.toThrow("offline");
});

test("zero inherited TTL disables the implicit reviewer default while explicit operation overrides remain enabled", async () => {
  const instance = new GitLabService() as unknown as ServiceInternals;
  configuration.ttl = 0;
  configuration.override = null;
  expect(await instance.ttl("GitLabReviewerDirectory")).toBe(0);
  configuration.override = 120;
  expect(await instance.ttl("GitLabReviewerDirectory")).toBe(120);
  configuration.override = null;
  configuration.ttl = 300;
  expect(await instance.ttl("GitLabReviewerDirectory")).toBe(86400);
});

test("accepts a disabled per-operation cache override and rejects negative TTLs", async () => {
  const instance = new GitLabService();
  vi.spyOn(instance, "cacheTtlOverrides").mockResolvedValue([]);
  await instance.saveCacheTtlOverride("GitLabPipelines", 0);
  expect(overrides.upsert).toHaveBeenCalledWith({
    where: { operation: "GitLabPipelines" },
    create: { operation: "GitLabPipelines", ttlSeconds: 0 },
    update: { ttlSeconds: 0 },
  });
  await expect(
    instance.saveCacheTtlOverride("GitLabPipelines", -1),
  ).rejects.toThrow("0 to 86400 seconds");
});
