import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  agentEventBus,
  GITHUB_PULL_REQUEST_OBSERVED_TOPIC,
} from "@/services/agent-control";
import {
  clearGitHubRestRateLimitPause,
  type GitHubRateLimitMetadata,
} from "./github-rate-limit";

import { GITHUB_REST_OPERATIONS } from "./github-rest-operations";
import {
  type ActiveRunRow,
  type ActiveWorkflowObservation,
  githubCredentialKey,
  githubWebhookCoverageKey,
} from "./github-actions-inventory";

const mergeLocks = vi.hoisted(() => ({
  blockedReason: vi.fn(async () => null as string | null),
  hasLocal: vi.fn(async () => false),
  reserve: vi.fn(
    async (
      _origin: string,
      _branch: string,
      task: (reservation: {
        markSubmitted(): Promise<void>;
      }) => Promise<unknown>,
    ) => task({ markSubmitted: async () => {} }),
  ),
  recover: vi.fn(async () => {}),
}));
vi.mock("@/services/operation-locks/operation-locks.service", () => ({
  mergeReservationBlockedReason: mergeLocks.blockedReason,
  hasLocalSourceWorktrees: mergeLocks.hasLocal,
  withMergeReservation: mergeLocks.reserve,
  recoverMergeReservations: mergeLocks.recover,
}));

const inventory = vi.hoisted(() => ({
  states: new Map<
    string,
    {
      activeCredentialKey: string;
      activeReconciledAt: Date;
      activeWebhookKey?: string;
    }
  >(),
  counts: new Map<string, number>(),
  rows: new Map<string, ActiveRunRow[]>(),
  observe: vi.fn(async () => undefined),
}));
vi.mock("./github-actions-inventory", async (original) => ({
  ...(await original<typeof import("./github-actions-inventory")>()),
  GitHubActionsInventory: class {
    observe = inventory.observe;
    async state(id: string) {
      return inventory.states.get(id) ?? null;
    }
    async reconcile(
      id: string,
      key: string,
      runs: ActiveWorkflowObservation[],
      startedAt: Date,
    ) {
      inventory.states.set(id, {
        activeCredentialKey: key,
        activeReconciledAt: startedAt,
      });
      inventory.counts.set(id, runs.length);
      inventory.rows.set(
        id,
        runs.map((run) => ({
          id: run.id,
          codebaseRepositoryId: id,
          workflowRunId: run.id,
          runAttempt: run.runAttempt,
          activeScopeJson: run.scope ? JSON.stringify(run.scope) : null,
        })),
      );
    }
    async count(
      ids: string[],
      key: string,
      scoped?: (rows: ActiveRunRow[]) => Promise<number | null>,
    ) {
      return ids.every(
        (id) => inventory.states.get(id)?.activeCredentialKey === key,
      )
        ? scoped
          ? scoped(ids.flatMap((id) => inventory.rows.get(id) ?? []))
          : ids.reduce((sum, id) => sum + (inventory.counts.get(id) ?? 0), 0)
        : null;
    }
  },
}));

const state = vi.hoisted(() => ({
  restRateLimit: null as GitHubRateLimitMetadata | null,
  mergePreferences: {} as Record<string, unknown>,
  apiToken: "secret-token" as string | null,
  webhookSecret: null as string | null,
  credentialStoreReadOnly: false,
  credentialWritabilityChecks: 0,
  appSettings: {
    id: "default",
    appId: "123",
    installationId: "456",
    privateKey: "stored-private-key",
    apiBaseUrl: "https://api.github.com",
    graphqlUrl: "https://api.github.com/graphql",
    keyFingerprint: "SHA256:fingerprint",
    appSlug: "workflow-rerunner",
    appOwnerLogin: "bludesign",
    appOwnerType: "Organization",
    accountLogin: "acme",
    repositorySelection: "selected",
    actionsPermission: "write",
    checksPermission: "read",
    commitStatusesPermission: "read",
    webhookEventsJson: JSON.stringify([
      "workflow_run",
      "workflow_job",
      "check_run",
      "check_suite",
      "status",
    ]),
    enhancedPipelineWebhooksEnabled: false,
    verifiedAt: new Date(0),
    createdAt: new Date(0),
    updatedAt: new Date(0),
  } as {
    id: string;
    appId: string;
    installationId: string;
    privateKey: string;
    apiBaseUrl: string;
    graphqlUrl: string;
    keyFingerprint: string;
    appSlug: string;
    appOwnerLogin: string | null;
    appOwnerType: string | null;
    accountLogin: string;
    repositorySelection: string;
    actionsPermission: string;
    checksPermission: string;
    commitStatusesPermission: string;
    webhookEventsJson: string;
    enhancedPipelineWebhooksEnabled: boolean;
    verifiedAt: Date;
    webhookUrl?: string | null;
    webhookConfiguredAt?: Date | null;
    createdAt: Date;
    updatedAt: Date;
  } | null,
  auditEvents: [] as Array<Record<string, unknown>>,
  webhookDeliveries: [] as Array<{
    deliveryId: string;
    event: string;
    action: string | null;
    repositoryName: string | null;
    workflowRunId: string | null;
    outcome: string;
    error: string | null;
    receivedAt: Date;
    processedAt: Date | null;
  }>,
  linkedCodebaseRepository: null as {
    id: string;
    canonicalOrigin: string;
  } | null,
  linkedWorktree: null as {
    id: string;
    branch: string;
    highlightColor?: string | null;
  } | null,
  worktreeDetail: null as {
    id: string;
    branch: string | null;
    headSha: string | null;
    codebase: {
      repository: {
        id: string;
        canonicalOrigin: string;
        jiraBranchRegex: string | null;
      };
    };
  } | null,
  codebaseRepositoryOrigins: [] as string[],
  checkedOut: new Map<string, string[]>(),
  codebaseRepositories: [
    {
      id: "codebase-repository-1",
      canonicalOrigin: "github.com/acme/widgets",
      name: "widgets",
      jiraBranchRegex: String.raw`\b([A-Z]+-\d+)\b`,
    },
  ] as Array<{
    id: string;
    canonicalOrigin: string;
    name: string;
    jiraBranchRegex: string | null;
  }>,
  worktrees: [] as Array<{
    id: string;
    branch: string | null;
    highlightColor?: string | null;
    updatedAt: Date;
    codebase: { repositoryId: string };
  }>,
  repositories: [
    {
      id: "local-repository-1",
      githubId: "repository-1",
      owner: "acme",
      name: "widgets",
      nameWithOwner: "acme/widgets",
      url: "https://github.com/acme/widgets",
      jiraKeyRegex: String.raw`\b([A-Z]+-\d+)\b`,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    },
  ],
}));

const appClient = vi.hoisted(() => ({
  cancel: vi.fn(),
  clearTokenCache: vi.fn(),
  graphql: vi.fn(),
  listJobs: vi.fn(),
  registration: vi.fn(),
  rerun: vi.fn(),
  rerunJob: vi.fn(),
  verify: vi.fn(),
  configureWebhook: vi.fn(),
}));

const cacheClient = vi.hoisted(() => ({
  query: vi.fn(),
  clear: vi.fn(),
  clearForCredentialChange: vi.fn(),
  recordGraphqlTransportCall: vi.fn(),
  recordRestCall: vi.fn(),
}));

vi.mock("./github-pipeline-status.service", () => ({
  GitHubPipelineStatusService: class {
    async observeSnapshot(input: {
      repositoryGithubId?: string;
      repositoryNameWithOwner?: string;
      repositoryUrl?: string;
      headSha?: string;
      graphqlRollupStatus?: string | null;
      pipelines: Array<Record<string, unknown>>;
    }) {
      return {
        snapshot: {
          repositoryGithubId: input.repositoryGithubId ?? "repository-1",
          repositoryNameWithOwner:
            input.repositoryNameWithOwner ?? "acme/widgets",
          repositoryUrl:
            input.repositoryUrl ?? "https://github.com/acme/widgets",
          headSha: input.headSha ?? "head-sha",
          pipelineStatus: input.graphqlRollupStatus ?? "NONE",
          pipelines: input.pipelines.map((pipeline) => ({
            id: pipeline.id,
            name: pipeline.name,
            status: pipeline.status,
            url: pipeline.url ?? null,
            checkSuiteId: pipeline.checkSuiteId ?? null,
            canRetry: pipeline.canRetry ?? false,
            retryUnavailableReason: pipeline.retryUnavailableReason ?? null,
            jobs: pipeline.jobs ?? [],
            workflowRunId: pipeline.workflowRunId ?? null,
            workflowId: pipeline.workflowId ?? null,
            runNumber: pipeline.runNumber ?? null,
            runAttempt: pipeline.runAttempt ?? null,
          })),
          revision: 1,
          updatedAt: new Date(0).toISOString(),
        },
        changedPipeline: null,
      };
    }

    async observeWorkflowRuns(runs: Array<Record<string, unknown>>) {
      return new Map(
        runs.map((run) => [
          run.id,
          {
            ...run,
            workflowRunId: run.id,
            jobs: [],
            revision: 1,
            isCurrent: true,
          },
        ]),
      );
    }

    async observeJobs() {
      return null;
    }

    async optimisticByCheckSuite() {
      return null;
    }

    async optimisticByWorkflowRun() {
      return null;
    }

    async optimisticJobByCheckSuite() {
      return null;
    }

    async optimisticJobByWorkflowRun() {
      return null;
    }
  },
}));

vi.mock("@/services/github/github-cache", () => ({
  GitHubCache: class {
    query = cacheClient.query;

    async mutation<T>(input: { fetcher: () => Promise<{ data: T }> }) {
      return (await input.fetcher()).data;
    }

    async clear() {
      return cacheClient.clear();
    }

    async clearForCredentialChange(authentication: "PAT" | "APP") {
      return cacheClient.clearForCredentialChange(authentication);
    }

    recordGraphqlTransportCall = cacheClient.recordGraphqlTransportCall;
    recordRestCall = cacheClient.recordRestCall;
  },
}));

vi.mock("@/server/github/github-app", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("@/server/github/github-app")>();
  return {
    ...original,
    cancelGitHubActionsWorkflow: appClient.cancel,
    clearGitHubAppTokenCache: appClient.clearTokenCache,
    githubAppGraphql: appClient.graphql,
    listGitHubActionsWorkflowJobs: appClient.listJobs,
    getGitHubAppRegistration: appClient.registration,
    rerunGitHubActionsJob: appClient.rerunJob,
    rerunGitHubActionsWorkflow: appClient.rerun,
    verifyGitHubAppConfiguration: appClient.verify,
    configureGitHubAppWebhook: appClient.configureWebhook,
  };
});

vi.mock("@/services/credentials", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("@/services/credentials")>();
  return {
    ...original,
    CredentialService: class {
      async assertWritable() {
        state.credentialWritabilityChecks += 1;
        if (state.credentialStoreReadOnly) {
          throw Object.assign(new Error("Credential storage is read-only"), {
            code: "CREDENTIAL_STORE_READ_ONLY",
          });
        }
      }

      async isConfigured(descriptor: { id: string }) {
        return descriptor.id.endsWith("/private-key")
          ? Boolean(state.appSettings?.privateKey)
          : descriptor.id.endsWith("/webhook-secret")
            ? Boolean(state.webhookSecret)
            : Boolean(state.apiToken);
      }

      async getText(descriptor: { id: string }) {
        return descriptor.id.endsWith("/private-key")
          ? (state.appSettings?.privateKey ?? null)
          : descriptor.id.endsWith("/webhook-secret")
            ? state.webhookSecret
            : state.apiToken;
      }

      async getJson(descriptor: { id: string }) {
        if (!descriptor.id.endsWith("/settings") || !state.appSettings) {
          return null;
        }
        return {
          appId: state.appSettings.appId,
          installationId: state.appSettings.installationId,
          webhookUrl: state.appSettings.webhookUrl ?? null,
        };
      }

      async setText(
        descriptor: { id: string },
        value: string,
        mutation?: (transaction: unknown) => Promise<void>,
      ) {
        const prisma = await (
          await import("@/data/prisma-client")
        ).getPrismaClient();
        await mutation?.(prisma);
        if (descriptor.id.startsWith("github-app/")) {
          if (state.appSettings) state.appSettings.privateKey = value;
        } else {
          state.apiToken = value;
        }
      }

      async setMany(
        entries: Array<{
          descriptor: { id: string };
          value: Uint8Array;
        }>,
        mutation?: (transaction: unknown) => Promise<void>,
      ) {
        const prisma = await (
          await import("@/data/prisma-client")
        ).getPrismaClient();
        await mutation?.(prisma);
        for (const entry of entries) {
          if (entry.descriptor.id.endsWith("/settings")) {
            const connection = JSON.parse(
              Buffer.from(entry.value).toString("utf8"),
            ).value as {
              appId: string;
              installationId: string;
              webhookUrl: string | null;
            };
            if (state.appSettings) {
              Object.assign(state.appSettings, connection);
            }
          } else if (entry.descriptor.id.endsWith("/private-key")) {
            if (state.appSettings) {
              state.appSettings.privateKey = Buffer.from(entry.value).toString(
                "utf8",
              );
            }
          } else if (entry.descriptor.id.endsWith("/webhook-secret")) {
            state.webhookSecret = Buffer.from(entry.value).toString("utf8");
          }
        }
      }

      async delete(
        descriptor: { id: string },
        mutation?: (transaction: unknown) => Promise<void>,
      ) {
        const prisma = await (
          await import("@/data/prisma-client")
        ).getPrismaClient();
        await mutation?.(prisma);
        if (descriptor.id.startsWith("github-app/")) state.appSettings = null;
        else state.apiToken = null;
      }

      async deleteMany(
        descriptors: Array<{ id: string }>,
        mutation?: (transaction: unknown) => Promise<void>,
      ) {
        const prisma = await (
          await import("@/data/prisma-client")
        ).getPrismaClient();
        await mutation?.(prisma);
        if (
          descriptors.some((descriptor) =>
            descriptor.id.startsWith("github-app/"),
          )
        ) {
          state.appSettings = null;
          state.webhookSecret = null;
        }
      }
    },
  };
});

vi.mock("@/data/prisma-client", () => ({
  getPrismaClient: async () => {
    const prisma = {
      reviewerDirectorySnapshot: { deleteMany: async () => ({ count: 0 }) },
      gitHubSettings: {
        findUnique: async () => ({
          id: "default",
          defaultJiraKeyRegex: String.raw`\b([A-Z]+-\d+)\b`,
          ...state.mergePreferences,
          actionsNotificationPollIntervalSeconds: 60,
          cacheTtlSeconds: 300,
          createdAt: new Date(0),
          updatedAt: new Date(0),
        }),
        upsert: async ({
          create,
          update,
        }: {
          create: Record<string, unknown>;
          update: Record<string, unknown>;
        }) => {
          state.mergePreferences = {
            ...state.mergePreferences,
            ...create,
            ...update,
          };
          return {
            id: "default",
            defaultJiraKeyRegex: String.raw`\b([A-Z]+-\d+)\b`,
            ...state.mergePreferences,
            actionsNotificationPollIntervalSeconds: 60,
            cacheTtlSeconds: 300,
            createdAt: new Date(0),
            updatedAt: new Date(0),
            ...create,
            ...update,
          };
        },
      },
      gitHubRepository: {
        findMany: async () => state.repositories,
        findUnique: async ({ where }: { where: { githubId?: string } }) =>
          state.repositories.find(
            (repository) => repository.githubId === where.githubId,
          ) ?? null,
      },
      codebase: {
        findMany: async ({
          where,
        }: {
          where: { repository: { canonicalOrigin: string } };
        }) => [
          {
            defaultBranch: "main",
            branch: "main",
            worktrees: (
              state.checkedOut.get(where.repository.canonicalOrigin) ?? []
            ).map((branch) => ({ branch })),
            repository: { defaultBranchPatternsJson: '["release/*"]' },
          },
        ],
      },
      codebaseRepository: {
        findMany: async () => state.codebaseRepositories,
        findUnique: async ({ where }: { where: { id: string } }) =>
          state.codebaseRepositories.find(
            (repository) => repository.id === where.id,
          ) ?? null,
        findFirst: async ({
          where,
        }: {
          where: { canonicalOrigin: string };
        }) => {
          state.codebaseRepositoryOrigins.push(where.canonicalOrigin);
          return state.linkedCodebaseRepository?.canonicalOrigin ===
            where.canonicalOrigin
            ? { id: state.linkedCodebaseRepository.id }
            : null;
        },
      },
      worktree: {
        findMany: async ({ where }: { where: { codebase?: unknown } }) =>
          where.codebase
            ? [...state.worktrees].sort(
                (left, right) =>
                  right.updatedAt.getTime() - left.updatedAt.getTime(),
              )
            : [],
        findFirst: async ({ where }: { where: { branch: string } }) =>
          state.linkedWorktree?.branch === where.branch
            ? {
                id: state.linkedWorktree.id,
                highlightColor: state.linkedWorktree.highlightColor ?? null,
              }
            : null,
        findUnique: async ({ where }: { where: { id: string } }) =>
          state.worktreeDetail?.id === where.id ? state.worktreeDetail : null,
      },
      codebaseSettings: {
        findUnique: async () => ({
          id: "default",
          defaultJiraBranchRegex: String.raw`\b([A-Z]+-\d+)\b`,
        }),
      },
      gitHubAppSettings: {
        findUnique: async () => state.appSettings,
        upsert: async ({
          create,
          update,
        }: {
          create: object;
          update: object;
        }) => {
          const now = new Date();
          state.appSettings = state.appSettings
            ? { ...state.appSettings, ...update, updatedAt: now }
            : ({ ...create, createdAt: now, updatedAt: now } as NonNullable<
                typeof state.appSettings
              >);
          return state.appSettings;
        },
        update: async ({ data }: { data: object }) => {
          if (!state.appSettings) throw new Error("Missing settings");
          state.appSettings = {
            ...state.appSettings,
            ...data,
            updatedAt: new Date(),
          };
          return state.appSettings;
        },
        deleteMany: async () => {
          state.appSettings = null;
          return { count: 1 };
        },
      },
      gitHubRateLimitSnapshot: {
        findUnique: async () => state.restRateLimit,
        upsert: async () => ({}),
      },
      gitHubAuditEvent: {
        create: async ({ data }: { data: Record<string, unknown> }) => {
          state.auditEvents.push(data);
          return data;
        },
      },
      gitHubWebhookDelivery: {
        findFirst: async () => null,
        findMany: async ({ take, skip }: { take: number; skip: number }) =>
          state.webhookDeliveries.slice(skip, skip + take),
        count: async () => state.webhookDeliveries.length,
        deleteMany: async () => {
          const count = state.webhookDeliveries.length;
          state.webhookDeliveries = [];
          return { count };
        },
      },
    };

    return {
      ...prisma,
      $transaction: async <T>(
        callback: (transaction: typeof prisma) => Promise<T>,
      ) => callback(prisma),
    };
  },
}));

import {
  GitHubService,
  normalizeGitHubRepositoryName,
  normalizeJiraKeyRegex,
  parseJiraKey,
} from "./github.service";

function response(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function aliasedSearchData<T>(
  variables: Record<string, unknown>,
  connection: (query: string) => T,
): Record<string, T> {
  return Object.fromEntries(
    Object.entries(variables)
      .filter(([key]) => /^query\d*$/.test(key))
      .map(([key, query]) => [
        key === "query" ? "search" : `search${key.slice("query".length)}`,
        connection(String(query)),
      ]),
  );
}

function rawPullRequest(
  id: string,
  title: string,
  options: {
    author?: string;
    hasMoreThreads?: boolean;
    mergedAt?: string | null;
    pipeline?: string | null;
    reviewDecision?: string | null;
    requestedReviewerCount?: number;
    state?: "OPEN" | "CLOSED" | "MERGED";
  } = {},
) {
  return {
    id,
    workflow_id: 99,
    number: id === "pull-request-1" ? 17 : 18,
    title,
    ...(options.author && { author: { login: options.author } }),
    url: `https://github.com/acme/widgets/pull/${id}`,
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt:
      id === "pull-request-1"
        ? "2026-07-15T00:00:00.000Z"
        : "2026-07-14T00:00:00.000Z",
    state: options.state ?? "OPEN",
    mergedAt: options.mergedAt ?? null,
    headRefName: "feature/app-42",
    headRepository: { nameWithOwner: "acme/widgets" },
    repository: {
      id: "repository-1",
      nameWithOwner: "acme/widgets",
      url: "https://github.com/acme/widgets",
    },
    labels: {
      nodes: [{ name: "backend" }],
      pageInfo: { hasNextPage: false, endCursor: null },
    },
    statusCheckRollup: options.pipeline
      ? {
          state: options.pipeline,
          contexts: {
            nodes: [
              {
                __typename: "CheckRun",
                id: "check-run-1",
                name: "test",
                status: "COMPLETED",
                conclusion: options.pipeline,
                detailsUrl: "https://github.com/acme/widgets/actions/runs/1",
                checkSuite: {
                  id: "check-suite-1",
                  status: "COMPLETED",
                  conclusion: options.pipeline,
                  url: "https://github.com/acme/widgets/checks",
                  app: { name: "GitHub Actions", slug: "github-actions" },
                  workflowRun: {
                    databaseId: "1",
                    url: "https://github.com/acme/widgets/actions/runs/1",
                    runNumber: 1,
                    workflow: { name: "CI" },
                  },
                },
              },
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        }
      : null,
    reviewDecision: options.reviewDecision ?? null,
    reviewRequests: { totalCount: options.requestedReviewerCount ?? 0 },
    reviewThreads: {
      nodes: [{ isResolved: false }, { isResolved: true }],
      pageInfo: {
        hasNextPage: Boolean(options.hasMoreThreads),
        endCursor: options.hasMoreThreads ? "thread-cursor" : null,
      },
    },
  };
}

function rawActionsWorkflowRun(
  id: number,
  repository: string,
  createdAt: string,
  options: {
    branch?: string | null;
    conclusion?: string | null;
    displayTitle?: string;
    event?: string;
    name?: string;
    pullRequests?: number[];
    status?: string;
    workflowId?: number;
  } = {},
) {
  const [, name] = repository.split("/");
  return {
    id,
    workflow_id: options.workflowId,
    name: options.name ?? "CI",
    display_title: options.displayTitle ?? `Run ${id}`,
    run_number: id,
    run_attempt: 1,
    event: options.event ?? "pull_request",
    status: options.status ?? "completed",
    conclusion: options.conclusion ?? "success",
    html_url: `https://github.com/${repository}/actions/runs/${id}`,
    head_branch:
      options.branch === undefined ? "feature/APP-42" : options.branch,
    head_sha: `sha-${id}`,
    check_suite_node_id: `check-suite-${id}`,
    repository: {
      node_id: `repository-${name}`,
      full_name: repository,
      html_url: `https://github.com/${repository}`,
    },
    pull_requests: (options.pullRequests ?? []).map((number) => ({ number })),
    run_started_at: createdAt,
    created_at: createdAt,
    updated_at: createdAt,
    triggering_actor: {
      login: "octocat",
      avatar_url: "https://avatars.githubusercontent.com/u/1?v=4",
      html_url: "https://github.com/octocat",
    },
  };
}

function rawReviewThread(
  id: string,
  options: {
    resolved?: boolean;
    author?: string;
    createdAt?: string;
    hasMoreComments?: boolean;
    pullRequestId?: string;
    pullRequestNumber?: number;
    headRefName?: string;
    headRepository?: { nameWithOwner: string } | null;
  } = {},
) {
  const pullRequestId = options.pullRequestId ?? "review-pull-request-1";
  const pullRequestNumber = options.pullRequestNumber ?? 21;
  return {
    id,
    isResolved: options.resolved ?? false,
    isOutdated: false,
    subjectType: "LINE",
    path: "src/index.ts",
    line: 12,
    startLine: 10,
    originalLine: 11,
    originalStartLine: 9,
    viewerCanReply: true,
    viewerCanResolve: true,
    viewerCanUnresolve: true,
    resolvedBy: null,
    pullRequest: {
      id: pullRequestId,
      number: pullRequestNumber,
      title: `Review pull request ${pullRequestNumber}`,
      url: `https://github.com/acme/widgets/pull/${pullRequestNumber}`,
      headRefName: options.headRefName ?? "feature/app-42",
      headRepository:
        options.headRepository === undefined
          ? { nameWithOwner: "acme/widgets" }
          : options.headRepository,
      repository: { nameWithOwner: "acme/widgets" },
    },
    comments: {
      nodes: [
        {
          id: `${id}-root`,
          body: `Root ${id}`,
          bodyText: `Root ${id}`,
          bodyHTML: `<p>Root ${id}</p>`,
          url: `https://github.com/acme/widgets/pull/${pullRequestNumber}#discussion_r1`,
          author: {
            login: options.author ?? "reviewer",
            avatarUrl: "https://avatars.example/reviewer",
            url: "https://github.com/reviewer",
          },
          createdAt: options.createdAt ?? "2026-07-15T00:00:00.000Z",
          updatedAt: options.createdAt ?? "2026-07-15T00:00:00.000Z",
          replyTo: null,
        },
      ],
      pageInfo: {
        hasNextPage: options.hasMoreComments ?? false,
        endCursor: options.hasMoreComments ? "comment-cursor" : null,
      },
    },
  };
}

beforeEach(() => {
  mergeLocks.blockedReason.mockReset().mockResolvedValue(null);
  mergeLocks.hasLocal.mockReset().mockResolvedValue(false);
  mergeLocks.reserve.mockClear();
  inventory.states.clear();
  inventory.counts.clear();
  inventory.rows.clear();
  state.checkedOut.clear();
  inventory.observe.mockClear();
  state.restRateLimit = null;
  clearGitHubRestRateLimitPause("PAT");
  cacheClient.query.mockReset().mockImplementation(async (input) => {
    const result = await input.fetcher();
    return {
      data: result.data,
      source: "LIVE",
      stale: false,
      fetchedAt: new Date(),
      entryId: "test-entry",
    };
  });
  state.mergePreferences = {};
  cacheClient.clear.mockReset();
  cacheClient.clear.mockResolvedValue(true);
  cacheClient.clearForCredentialChange.mockReset();
  cacheClient.clearForCredentialChange.mockResolvedValue(true);
  cacheClient.recordGraphqlTransportCall.mockReset();
  cacheClient.recordGraphqlTransportCall.mockResolvedValue(undefined);
  cacheClient.recordRestCall.mockReset();
  cacheClient.recordRestCall.mockResolvedValue(undefined);
  state.apiToken = "secret-token";
  state.webhookSecret = null;
  state.credentialStoreReadOnly = false;
  state.credentialWritabilityChecks = 0;
  state.repositories = [
    {
      id: "local-repository-1",
      githubId: "repository-1",
      owner: "acme",
      name: "widgets",
      nameWithOwner: "acme/widgets",
      url: "https://github.com/acme/widgets",
      jiraKeyRegex: String.raw`\b([A-Z]+-\d+)\b`,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    },
  ];
  state.appSettings = {
    id: "default",
    appId: "123",
    installationId: "456",
    privateKey: "stored-private-key",
    apiBaseUrl: "https://api.github.com",
    graphqlUrl: "https://api.github.com/graphql",
    keyFingerprint: "SHA256:fingerprint",
    appSlug: "workflow-rerunner",
    appOwnerLogin: "bludesign",
    appOwnerType: "Organization",
    accountLogin: "acme",
    repositorySelection: "selected",
    actionsPermission: "write",
    checksPermission: "read",
    commitStatusesPermission: "read",
    webhookEventsJson: JSON.stringify([
      "workflow_run",
      "workflow_job",
      "check_run",
      "check_suite",
      "status",
    ]),
    enhancedPipelineWebhooksEnabled: false,
    verifiedAt: new Date(0),
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
  state.auditEvents = [];
  state.webhookDeliveries = [];
  state.linkedCodebaseRepository = null;
  state.linkedWorktree = null;
  state.worktreeDetail = null;
  state.codebaseRepositoryOrigins = [];
  state.codebaseRepositories = [
    {
      id: "codebase-repository-1",
      canonicalOrigin: "github.com/acme/widgets",
      name: "widgets",
      jiraBranchRegex: String.raw`\b([A-Z]+-\d+)\b`,
    },
  ];
  state.worktrees = [];
  appClient.clearTokenCache.mockReset();
  appClient.graphql.mockReset();
  appClient.graphql.mockResolvedValue({
    data: { repository: { id: "repository-1" } },
    githubRequestId: "GRAPHQL-1",
  });
  appClient.listJobs.mockReset();
  appClient.listJobs.mockResolvedValue([
    {
      id: 11,
      name: "test",
      status: "completed",
      conclusion: "failure",
      html_url: "https://github.com/acme/widgets/actions/runs/1/job/11",
      steps: [
        {
          number: 1,
          name: "Set up job",
          status: "completed",
          conclusion: "success",
        },
        {
          number: 2,
          name: "Run tests",
          status: "completed",
          conclusion: "failure",
        },
      ],
    },
  ]);
  appClient.rerun.mockReset();
  appClient.rerun.mockResolvedValue({ githubRequestId: "REST-1" });
  appClient.rerunJob.mockReset();
  appClient.rerunJob.mockResolvedValue({ githubRequestId: "REST-JOB-1" });
  appClient.cancel.mockReset();
  appClient.cancel.mockResolvedValue({ githubRequestId: "REST-CANCEL-1" });
  appClient.verify.mockReset();
  appClient.verify.mockImplementation(async (credentials) => ({
    appId: credentials.appId.trim(),
    installationId: credentials.installationId.trim(),
    keyFingerprint: "SHA256:new-fingerprint",
    appSlug: "workflow-rerunner",
    appOwnerLogin: "bludesign",
    appOwnerType: "Organization",
    accountLogin: "acme",
    repositorySelection: "selected",
    actionsPermission: "write",
    checksPermission: "read",
    commitStatusesPermission: "read",
    webhookEvents: [
      "workflow_run",
      "workflow_job",
      "check_run",
      "check_suite",
      "status",
    ],
    viewerLogin: "workflow-rerunner[bot]",
    verifiedAt: new Date("2026-07-16T00:00:00.000Z"),
  }));
  appClient.registration.mockReset();
  appClient.registration.mockResolvedValue({
    appSlug: "workflow-rerunner",
    appOwnerLogin: "bludesign",
    appOwnerType: "Organization",
    githubRequestId: "APP-1",
  });
  appClient.configureWebhook.mockReset();
  appClient.configureWebhook.mockResolvedValue({
    configured: true,
    githubRequestId: "HOOK-1",
  });
  vi.unstubAllGlobals();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  clearGitHubRestRateLimitPause("PAT");
});

describe("GitHub service", () => {
  test("counts and lists authored requests, eligible checkouts and all active runs independently", async () => {
    state.checkedOut.set("github.com/acme/widgets", [
      "feature",
      "protected",
      "main",
    ]);
    const run = (
      id: number,
      branch: string,
      pullRequests: number[] = [88],
    ) => ({
      ...rawActionsWorkflowRun(id, "acme/widgets", "2026-07-21T12:00:00Z", {
        branch,
        pullRequests,
        status: "in_progress",
        event: "push",
      }),
      conclusion: null,
    });
    const runs = [
      run(4, "main", []),
      run(3, "feature"),
      run(2, "protected"),
      { ...run(1, "feature"), head_repository: { full_name: "fork/widgets" } },
    ];
    state.worktrees = [
      {
        id: "local-widgets",
        branch: "feature",
        updatedAt: new Date("2026-07-14T00:00:00.000Z"),
        codebase: { repositoryId: "codebase-repository-1" },
      },
    ];
    let protectedFeature = false;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/actions/runs")) {
        const status = new URL(url).searchParams.get("status");
        const rows = status && status !== "in_progress" ? [] : runs;
        return response({ total_count: rows.length, workflow_runs: rows });
      }
      if (url.includes("/commits/sha-4/pulls"))
        return response([
          { number: 42, state: "closed", merged_at: "2026-07-21" },
        ]);
      if (url.endsWith("/acme/widgets"))
        return response({ default_branch: "main" });
      if (url.endsWith("/branches/protected"))
        return response({ protected: true });
      if (url.endsWith("/branches/feature"))
        return response({ protected: protectedFeature });
      const { variables } = JSON.parse(String(init?.body));
      const data: Record<string, unknown> = {};
      for (let i = 0; variables[`number${i}`]; i++) {
        const mine =
          variables[`number${i}`] === 42 && state.apiToken === "secret-token";
        data[`request${i}`] = {
          pullRequest: {
            viewerDidAuthor: mine,
            author: { login: mine ? "me" : "other" },
          },
        };
      }
      return response({ data });
    });
    vi.stubGlobal("fetch", fetchMock);
    const service = new GitHubService();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    for (const [scope, ids] of [
      ["MINE", ["4"]],
      ["RELEVANT", ["4", "3"]],
      ["ALL", ["4", "3", "2", "1"]],
    ] as const) {
      expect(await service.activeActionsCount(scope)).toBe(ids.length);
      const reads = fetchMock.mock.calls.length;
      expect(await service.cachedActiveActionsCount(scope)).toBe(ids.length);
      expect(fetchMock).toHaveBeenCalledTimes(reads);
      const page = await service.actionsWorkflowRuns(
        null,
        25,
        null,
        null,
        null,
        "ACTIONS_PAGE",
        false,
        false,
        false,
        scope,
      );
      expect(page.items.map((item) => item.id)).toEqual(ids);
      expect(page.repositoryErrors).toEqual([]);
      if (scope === "ALL") {
        expect(page.items.find((item) => item.id === "3")?.worktreeId).toBe(
          "local-widgets",
        );
        expect(
          page.items.find((item) => item.id === "1")?.worktreeId,
        ).toBeNull();
      }
    }
    expect(
      fetchMock.mock.calls.filter(([url]) => url.endsWith("/branches/feature")),
    ).toHaveLength(1);
    protectedFeature = true;
    clock.mockReturnValue(Date.now() + 301_000);
    expect(await service.cachedActiveActionsCount("RELEVANT")).toBeNull();
    expect(await service.activeActionsCount("RELEVANT")).toBe(1);
    state.apiToken = "new-account";
    expect(await service.cachedActiveActionsCount("MINE")).toBeNull();
    expect(await service.activeActionsCount("MINE")).toBe(0);
  });

  test("filters before latest grouping, checks PR base repos and binds continuations to scope", async () => {
    state.codebaseRepositories.push({
      id: "codebase-repository-2",
      name: "platform",
      canonicalOrigin: "github.com/acme/platform",
      jiraBranchRegex: null,
    });
    const rows = Array.from({ length: 102 }, (_, i) => ({
      ...rawActionsWorkflowRun(200 - i, "acme/widgets", "2026-07-21T12:00:00Z"),
      head_repository: { full_name: "contributor/widgets" },
      pull_requests: [
        {
          number: 17,
          base: {
            repo: {
              full_name: i === 101 ? "upstream/widgets" : "acme/widgets",
            },
          },
        },
      ],
    }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes("/acme/platform/actions/runs"))
          return response({
            total_count: 1,
            workflow_runs: [
              rawActionsWorkflowRun(
                300,
                "acme/platform",
                "2026-07-21T12:00:00Z",
                { pullRequests: [71] },
              ),
            ],
          });
        if (url.includes("/actions/runs")) {
          const start =
            (Number(new URL(url).searchParams.get("page")) - 1) * 100;
          return response({
            total_count: rows.length,
            workflow_runs: rows.slice(start, start + 100),
          });
        }
        const { variables } = JSON.parse(String(init?.body));
        const data: Record<string, unknown> = {};
        for (let i = 0; variables[`number${i}`]; i++) {
          data[`request${i}`] = {
            pullRequest: {
              viewerDidAuthor: variables[`owner${i}`] === "upstream",
            },
          };
        }
        return response({ data });
      }),
    );
    const service = new GitHubService();
    const read = (after: string | null, scope: "MINE" | "RELEVANT") =>
      service.actionsWorkflowRuns(
        null,
        25,
        after,
        null,
        null,
        "ACTIONS_PAGE",
        true,
        false,
        false,
        scope,
      );
    const first = await read(null, "MINE");
    expect(first).toMatchObject({ items: [], hasNextPage: true });
    await expect(read(first.endCursor, "RELEVANT")).rejects.toThrow("cursor");
    // The first scan checked 100 runs across both repositories. The next
    // reaches the provider page boundary before the first matching PR.
    const second = await read(first.endCursor, "MINE");
    expect(second).toMatchObject({ items: [], hasNextPage: true });
    const third = await read(second.endCursor, "MINE");
    expect(third.items.map((r) => r.id)).toEqual(["99"]);
    expect(third.items[0]?.pullRequests).toEqual([
      { number: 17, url: "https://github.com/upstream/widgets/pull/17" },
    ]);
    expect(third.hasNextPage).toBe(false);
  });

  test("unknown PR ownership does not become a false zero, a match or an unfiltered count", async () => {
    const run = {
      ...rawActionsWorkflowRun(1, "acme/widgets", "2026-07-21T12:00:00Z", {
        pullRequests: [42],
        status: "queued",
      }),
      conclusion: null,
    };
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes("/graphql"))
        return response({ data: { request0: null } });
      const status = new URL(url).searchParams.get("status");
      const rows = !status || status === "queued" ? [run] : [];
      return response({ total_count: rows.length, workflow_runs: rows });
    });
    vi.stubGlobal("fetch", fetchMock);
    const service = new GitHubService();
    await expect(service.activeActionsCount("MINE")).rejects.toThrow(
      "inventory",
    );
    const reads = fetchMock.mock.calls.length;
    expect(await service.cachedActiveActionsCount("MINE")).toBeNull();
    expect(await service.cachedActiveActionsCount("ALL")).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(reads);
    const page = await service.actionsWorkflowRuns(
      null,
      25,
      null,
      null,
      null,
      "ACTIONS_PAGE",
      true,
      false,
      false,
      "MINE",
    );
    expect(page.items).toEqual([]);
    expect(page.repositoryErrors).toHaveLength(1);
  });

  test("hydrates legacy inventory rows on a provider refresh and uses the linked PR's fork for checkout", async () => {
    const repository = "codebase-repository-1";
    inventory.states.set(repository, {
      activeCredentialKey: githubCredentialKey(state.apiToken!),
      activeReconciledAt: new Date(),
    });
    inventory.rows.set(repository, [
      {
        id: "legacy",
        codebaseRepositoryId: repository,
        workflowRunId: "17",
        runAttempt: 1,
        activeScopeJson: null,
      },
    ]);
    state.checkedOut.set("github.com/fork/widgets", ["feature/APP-42"]);
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/acme/widgets/actions/runs/17"))
        return response({
          ...rawActionsWorkflowRun(17, "acme/widgets", "2026-07-21T12:00:00Z"),
          status: "queued",
          conclusion: null,
          pull_requests: [
            {
              number: 9,
              head: {
                repo: { url: "https://api.github.com/repos/Fork/widgets" },
              },
            },
          ],
        });
      if (url.endsWith("/fork/widgets"))
        return response({ default_branch: "main" });
      if (url.endsWith("/fork/widgets/branches/feature%2FAPP-42"))
        return response({ protected: false });
      throw new Error(`Unexpected GitHub request ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const service = new GitHubService();
    expect(await service.cachedActiveActionsCount("RELEVANT")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await service.activeActionsCount("RELEVANT")).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(inventory.observe).toHaveBeenCalledWith(
      repository,
      [
        expect.objectContaining({
          scope: expect.objectContaining({
            headRepository: "Fork/widgets",
            requests: [{ repository: "acme/widgets", number: 9 }],
          }),
        }),
      ],
      "REST",
    );
  });

  test("reuses reconciled sidebar counts for five minutes independently of page cache clearing", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const fetchMock = vi.fn(async (url: string) =>
      response({
        total_count: 2,
        workflow_runs: [1, 2].map((id) => ({
          ...rawActionsWorkflowRun(id, "acme/widgets", "2026-07-21T12:00:00Z"),
          status: new URL(url).searchParams.get("status"),
        })),
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const service = new GitHubService();
    expect(
      await Promise.all([
        service.activeActionsCount(),
        service.activeActionsCount(),
      ]),
    ).toEqual([10, 10]);
    expect(fetchMock).toHaveBeenCalledTimes(5);
    clock.mockReturnValue(Date.now() + 60_000);
    expect(await service.activeActionsCount()).toBe(10);
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(cacheClient.recordRestCall).toHaveBeenCalledWith(
      expect.objectContaining({ requestSource: "SIDEBAR_COUNTS" }),
    );
    clock.mockReturnValue(Date.now() + 5 * 60_000);
    expect(await service.activeActionsCount()).toBe(10);
    expect(fetchMock).toHaveBeenCalledTimes(10);
    await service.clearCache();
    await service.activeActionsCount();
    expect(fetchMock).toHaveBeenCalledTimes(10);
  });

  test("uses fifteen-minute reconciliation only for repositories with verified webhook coverage", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-29T12:00:00Z"));
    state.webhookSecret = "secret";
    state.appSettings!.webhookUrl = "https://hooks.example/github";
    state.appSettings!.webhookConfiguredAt = new Date();
    const key = githubCredentialKey(state.apiToken!);
    inventory.states.set("codebase-repository-1", {
      activeCredentialKey: key,
      activeReconciledAt: new Date(),
      activeWebhookKey: githubWebhookCoverageKey(
        "456",
        state.appSettings!.verifiedAt,
      ),
    });
    inventory.counts.set("codebase-repository-1", 3);
    const fetchMock = vi.fn(async () =>
      response({ total_count: 0, workflow_runs: [] }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const service = new GitHubService();
    vi.setSystemTime(new Date(Date.now() + 5 * 60_000));
    expect(await service.activeActionsCount()).toBe(3);
    expect(fetchMock).not.toHaveBeenCalled();
    vi.setSystemTime(new Date(Date.now() + 10 * 60_000));
    expect(await service.activeActionsCount()).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(5);
    vi.useRealTimers();
  });

  test("shares settled workflow pages and caches empty PR associations, with explicit live refresh", async () => {
    const fetchMock = vi.fn(async (url: string) =>
      url.includes("/commits/")
        ? response([])
        : response({
            total_count: 1,
            workflow_runs: [
              rawActionsWorkflowRun(44, "acme/widgets", "2026-10-29T12:00:00Z"),
            ],
          }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const service = new GitHubService();
    await service.actionsWorkflowRuns();
    await service.actionsWorkflowRuns();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(
      fetchMock.mock.calls.some(([url]) => url.includes("per_page=100&page=1")),
    ).toBe(true);
    await service.actionsWorkflowRuns(
      null,
      25,
      null,
      null,
      null,
      "ACTIONS_PAGE",
      false,
      true,
    );
    expect(fetchMock).toHaveBeenCalledTimes(3);
    state.apiToken = "another-credential";
    await service.actionsWorkflowRuns();
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  test("ALL only looks up commit associations for visible latest runs", async () => {
    const runs = Array.from({ length: 100 }, (_, i) =>
      rawActionsWorkflowRun(
        100 - i,
        "acme/widgets",
        new Date(Date.UTC(2026, 9, 29, 12, 0, -i)).toISOString(),
        { workflowId: 1, branch: "main", event: "push" },
      ),
    );
    const fetchMock = vi.fn(async (url: string) =>
      url.includes("/commits/")
        ? response([])
        : response({ total_count: runs.length, workflow_runs: runs }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const page = await new GitHubService().actionsWorkflowRuns(
      null,
      25,
      null,
      null,
      null,
      "ACTIONS_PAGE",
      true,
      false,
      true,
      "ALL",
    );
    expect(page.items.map((item) => item.id)).toEqual(["100"]);
    expect(page.hasNextPage).toBe(false);
    expect(
      fetchMock.mock.calls.filter(([url]) => url.includes("/commits/")),
    ).toHaveLength(1);
  });

  test("does not scan duplicate history after selecting the final requested row", async () => {
    const runs = Array.from({ length: 100 }, (_, i) =>
      rawActionsWorkflowRun(
        100 - i,
        "acme/widgets",
        new Date(Date.UTC(2026, 9, 29, 12, 0, -i)).toISOString(),
        { workflowId: i < 25 ? i + 1 : 1, pullRequests: [17] },
      ),
    );
    const fetchMock = vi.fn(async () =>
      response({ total_count: 10_000, workflow_runs: runs }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const service = new GitHubService();
    const first = await service.actionsWorkflowRuns(
      null,
      25,
      null,
      null,
      null,
      "ACTIONS_PAGE",
      true,
    );
    expect(first.items).toHaveLength(25);
    expect(fetchMock).toHaveBeenCalledOnce();
    const second = await service.actionsWorkflowRuns(
      null,
      25,
      first.endCursor,
      null,
      null,
      "ACTIONS_PAGE",
      true,
    );
    expect(second.items).toEqual([]);
    expect(second.hasNextPage).toBe(true);
    expect(second.endCursor).not.toBe(first.endCursor);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  test("keeps the original discovery and readiness fetch times without publishing Action Center reads", async () => {
    const publish = vi.spyOn(agentEventBus, "publish");
    const service = new GitHubService();
    const pr = {
      ...rawPullRequest("pr", "Review this"),
      headRefOid: "head",
      isDraft: false,
    };
    const discovery = new Date("2026-07-15T01:00:00Z");
    const readiness = new Date("2026-07-15T01:01:00Z");
    cacheClient.query
      .mockResolvedValueOnce({
        fetchedAt: discovery,
        data: {
          search: {
            nodes: [pr],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      })
      .mockResolvedValueOnce({
        fetchedAt: readiness,
        data: { nodes: [{ ...pr, reviews: { nodes: [] } }] },
      });
    const page = await service.pullRequests("REVIEW_REQUESTED", null, {
      requestSource: "ACTION_CENTER_REQUESTS",
    });
    const states = await service.actionCenterRequestStates(page.items, "alice");
    expect(page.items[0]?.headFetchedAt).toBe(discovery.getTime());
    expect(states.get(pr.id)?.fetchedAt).toBe(readiness.getTime());
    expect(cacheClient.query).toHaveBeenLastCalledWith(
      expect.objectContaining({ serializeRefreshes: true }),
    );
    expect(publish).not.toHaveBeenCalledWith(
      GITHUB_PULL_REQUEST_OBSERVED_TOPIC,
      expect.anything(),
    );
  });

  test("batches Action Center states once per twenty-five unique PRs", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const { variables } = JSON.parse(String(init?.body));
      return response({
        data: {
          nodes: variables.ids.map((id: string) => ({
            id,
            state: "OPEN",
            isDraft: false,
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
            headRefOid: "head",
            reviewDecision: null,
            repository: { viewerPermission: "WRITE", squashMergeAllowed: true },
            reviews: { nodes: [{ state: "APPROVED" }] },
          })),
        },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const prs = Array.from({ length: 26 }, (_, i) => ({
      id: String(i),
      headRefOid: i === 1 ? "superseded" : "head",
    }));
    const states = await new GitHubService().actionCenterRequestStates(
      [...prs, prs[0]],
      "alice",
    );
    expect(states.size).toBe(26);
    expect(states.get("0")).toMatchObject({
      headMatches: true,
      approvalStatus: "NONE",
      viewerHasApproved: true,
      canMerge: true,
    });
    expect(states.get("1")).toMatchObject({
      headMatches: false,
      canMerge: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(cacheClient.query).toHaveBeenCalledWith(
      expect.objectContaining({ requestSource: "ACTION_CENTER_REQUESTS" }),
    );
  });

  test("detects ordinary behind status without blocking an otherwise mergeable PR and caches immutable comparisons", async () => {
    let baseSha = "base-1";
    const fetchMock = vi.fn(async (url: string) =>
      url.includes("/compare/")
        ? response({ behind_by: 3 })
        : response({
            data: {
              nodes: [
                {
                  id: "pr",
                  state: "OPEN",
                  isDraft: false,
                  mergeable: "MERGEABLE",
                  mergeStateStatus: "CLEAN",
                  headRefOid: "fork-head",
                  baseRef: { target: { oid: baseSha } },
                  reviewDecision: "APPROVED",
                  repository: {
                    nameWithOwner: "acme/app",
                    viewerPermission: "WRITE",
                    squashMergeAllowed: true,
                  },
                  reviews: { nodes: [] },
                },
              ],
            },
          }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const service = new GitHubService();
    const prs = [{ id: "pr", headRefOid: "fork-head" }];
    const first = await service.actionCenterRequestStates(prs, "alice");
    expect(first.get("pr")).toMatchObject({
      behindCount: 3,
      needsRebase: false,
      canMerge: true,
      approvalStatus: "APPROVED",
    });
    await service.actionCenterRequestStates(prs, "alice", true);
    expect(
      fetchMock.mock.calls.filter(([url]) => url.includes("/compare/")),
    ).toHaveLength(1);
    baseSha = "base-2";
    await service.actionCenterRequestStates(prs, "alice", true);
    expect(
      fetchMock.mock.calls.filter(([url]) => url.includes("/compare/")),
    ).toHaveLength(2);
    expect(
      fetchMock.mock.calls.some(([url]) =>
        url.endsWith("/compare/base-1...fork-head?per_page=1"),
      ),
    ).toBe(true);
  });

  test("caches repository reviewer reads and missing CODEOWNERS, with live refresh and worktree validation", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const fetchMock = vi.fn(async (url: string) =>
      url.includes("/contents/")
        ? response({ message: "Not Found" }, 404)
        : response({ id: 10 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const service = new GitHubService();
    const metadata = "/repos/acme/widgets";
    const codeowners = `${metadata}/contents/.github/CODEOWNERS?ref=main`;
    await service.reviewerRest(metadata);
    await service.reviewerRest(metadata);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await service.reviewerRest(metadata, false, true);
    await service.reviewerRest(metadata, true);
    await service.reviewerRest(metadata, true);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    await expect(service.reviewerRest(codeowners)).rejects.toThrow("Not Found");
    await expect(service.reviewerRest(codeowners)).rejects.toThrow("Not Found");
    expect(fetchMock).toHaveBeenCalledTimes(5);
    clock.mockReturnValue(Date.now() + 5 * 60_000);
    await expect(service.reviewerRest(codeowners)).rejects.toThrow("Not Found");
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  test("does not cache reviewer provider failures or share cached results across credentials", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(response({ message: "Unavailable" }, 503))
      .mockImplementation(async () => response({ id: 10 }));
    vi.stubGlobal("fetch", fetchMock);
    const service = new GitHubService();
    await expect(service.reviewerRest("/repos/acme/widgets")).rejects.toThrow(
      "Unavailable",
    );
    await expect(service.reviewerRest("/repos/acme/widgets")).resolves.toEqual({
      id: 10,
    });
    state.apiToken = "different-token";
    await service.reviewerRest("/repos/acme/widgets");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  test("serves cached reads during REST exhaustion but prevents new network requests until reset", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const fetchMock = vi.fn(async () => response({ id: 10 }));
    vi.stubGlobal("fetch", fetchMock);
    const service = new GitHubService();
    await service.reviewerRest("/repos/acme/widgets");
    const resetAt = new Date(Date.now() + 60_000);
    state.restRateLimit = {
      limit: 5000,
      remaining: 0,
      used: 5000,
      resource: "core",
      resetAt,
    };
    await service.reviewerRest("/repos/acme/widgets");
    await expect(
      service.reviewerRest("/repos/acme/widgets/branches"),
    ).rejects.toThrow("REST rate limit is exhausted");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(resetAt.getTime());
    await service.reviewerRest("/repos/acme/widgets/branches");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  test("counts all running and queued Actions across codebase repositories without enrichment", async () => {
    state.codebaseRepositories.push(
      {
        ...state.codebaseRepositories[0],
        id: "codebase-repository-2",
        canonicalOrigin: "github.com/acme/api",
      },
      {
        ...state.codebaseRepositories[0],
        id: "gitlab-repository",
        canonicalOrigin: "gitlab.com/acme/widgets",
      },
    );
    const totals: Record<string, number> = {
      in_progress: 128,
      queued: 3,
      requested: 2,
      waiting: 1,
      pending: 4,
    };
    let running = 0;
    let maximumRunning = 0;
    const fetchMock = vi.fn(async (url: string) => {
      running += 1;
      maximumRunning = Math.max(maximumRunning, running);
      await new Promise((resolve) => setTimeout(resolve, 0));
      running -= 1;
      const request = new URL(url);
      expect(request.pathname).toMatch(
        /^\/repos\/acme\/(widgets|api)\/actions\/runs$/,
      );
      expect(request.searchParams.get("per_page")).toBe("100");
      expect(request.searchParams.has("exclude_pull_requests")).toBe(false);
      const status = request.searchParams.get("status")!;
      expect(totals).toHaveProperty(status);
      const page = Number(request.searchParams.get("page"));
      const runs = Array.from({ length: totals[status] }, (_, i) => ({
        ...rawActionsWorkflowRun(i + 1, "acme/widgets", "2026-07-21T12:00:00Z"),
        status,
      }));
      return response({
        total_count: runs.length,
        workflow_runs: runs.slice((page - 1) * 100, page * 100),
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    expect(await new GitHubService().activeActionsCount()).toBe(276);
    expect(fetchMock).toHaveBeenCalledTimes(12);
    expect(maximumRunning).toBeLessThanOrEqual(4);
    expect(cacheClient.recordRestCall).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: GITHUB_REST_OPERATIONS.actions.listWorkflowRunsForRepo,
      }),
    );
  });

  test.each(["unconfigured", "no repositories"])(
    "returns zero active Actions when %s without provider requests",
    async (mode) => {
      if (mode === "unconfigured") state.apiToken = null;
      else state.codebaseRepositories = [];
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      expect(await new GitHubService().activeActionsCount()).toBe(0);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  test.each([-1, 1.5, "12", null])(
    "rejects an invalid active Actions count %s",
    async (total) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => response({ total_count: total })),
      );
      await expect(new GitHubService().activeActionsCount()).rejects.toThrow(
        "invalid active workflow run count",
      );
    },
  );

  test("rejects a partial active Actions scan rather than reporting a smaller total", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        new URL(url).searchParams.get("status") === "queued"
          ? response({ message: "Provider unavailable" }, 503)
          : response({ total_count: 0, workflow_runs: [] }),
      ),
    );
    await expect(new GitHubService().activeActionsCount()).rejects.toThrow(
      "Provider unavailable",
    );
  });

  test("persists merge preferences and preserves them on unrelated settings updates", async () => {
    const service = new GitHubService();
    const preferences = {
      defaultMergeMethod: "REBASE" as const,
      emptyMergeCommitDescription: true,
      defaultMoveTicketToDone: true,
      defaultDeleteWorktree: true,
    };
    expect(await service.saveSettings(preferences)).toMatchObject(preferences);
    expect(
      await service.saveSettings({
        actionsNotificationPollIntervalSeconds: 120,
      }),
    ).toMatchObject(preferences);
    expect(
      await service.saveSettings({ defaultDeleteWorktree: false }),
    ).toMatchObject({ ...preferences, defaultDeleteWorktree: false });
  });

  test("lists webhook deliveries only when GitHub webhooks are configured", async () => {
    const service = new GitHubService();

    await expect(service.webhookDeliveries(25, 0)).resolves.toEqual({
      enabled: false,
      items: [],
      total: 0,
      limit: 25,
      offset: 0,
    });

    if (!state.appSettings) throw new Error("Missing settings");
    state.appSettings.webhookUrl =
      "https://control.example/api/public/github/webhook";
    state.appSettings.webhookConfiguredAt = new Date(
      "2026-07-26T15:00:00.000Z",
    );
    state.webhookSecret = "webhook-secret";
    state.webhookDeliveries = [
      {
        deliveryId: "delivery-1",
        event: "workflow_run",
        action: "completed",
        repositoryName: "acme/widgets",
        workflowRunId: "42",
        outcome: "PROCESSED",
        error: null,
        receivedAt: new Date("2026-07-26T16:00:00.000Z"),
        processedAt: new Date("2026-07-26T16:00:01.000Z"),
      },
    ];

    await expect(service.webhookDeliveries(25, 0)).resolves.toEqual({
      enabled: true,
      total: 1,
      limit: 25,
      offset: 0,
      items: [
        {
          deliveryId: "delivery-1",
          event: "workflow_run",
          action: "completed",
          repositoryName: "acme/widgets",
          workflowRunId: "42",
          outcome: "PROCESSED",
          error: null,
          receivedAt: "2026-07-26T16:00:00.000Z",
          processedAt: "2026-07-26T16:00:01.000Z",
        },
      ],
    });

    await expect(service.clearWebhookDeliveries()).resolves.toBe(true);
    await expect(service.webhookDeliveries(25, 0)).resolves.toMatchObject({
      enabled: true,
      items: [],
      total: 0,
    });
  });

  test("backfills GitHub App registration ownership for existing settings", async () => {
    if (!state.appSettings) throw new Error("Missing settings");
    state.appSettings.appOwnerLogin = null;
    state.appSettings.appOwnerType = null;

    await expect(new GitHubService().getAppSettings()).resolves.toMatchObject({
      appSlug: "workflow-rerunner",
      appOwnerLogin: "bludesign",
      appOwnerType: "Organization",
    });
    expect(appClient.registration).toHaveBeenCalledWith(
      expect.objectContaining({ appId: "123", installationId: "456" }),
    );
  });

  test("validates repository names and Jira regex extraction", () => {
    expect(normalizeGitHubRepositoryName(" acme/widgets ")).toEqual({
      owner: "acme",
      name: "widgets",
    });
    expect(() => normalizeGitHubRepositoryName("widgets")).toThrow(
      "owner/name",
    );
    expect(normalizeJiraKeyRegex("")).toBeNull();
    expect(() => normalizeJiraKeyRegex("[")).toThrow("RE2 syntax");
    expect(() => normalizeJiraKeyRegex("(?=APP)")).toThrow("RE2 syntax");
    expect(parseJiraKey("ship app-42 now", String.raw`\b([A-Z]+-\d+)\b`)).toBe(
      "APP-42",
    );
    expect(parseJiraKey("APP-42", String.raw`\A([A-Z]+-\d+)\z`)).toBe("APP-42");
    expect(parseJiraKey("ship APP-42", null)).toBeNull();
  });

  test("discovers Auto Retry runs without loading jobs or supplementary pull requests", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes("/actions/runs?per_page=100")) {
        return response({
          workflow_runs: [
            rawActionsWorkflowRun(
              71,
              "acme/widgets",
              "2026-07-21T12:00:00.000Z",
              { conclusion: "failure", pullRequests: [17] },
            ),
            rawActionsWorkflowRun(
              72,
              "acme/widgets",
              "2026-07-21T12:01:00.000Z",
              { conclusion: "success" },
            ),
          ],
        });
      }
      throw new Error(`Unexpected Auto Retry request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const runs = await new GitHubService().autoRetryRuns(
      "codebase-repository-1",
    );

    expect(runs).toHaveLength(2);
    expect(runs.every((run) => run.jobs.length === 0)).toBe(true);
    expect(runs[0]?.pullRequests).toEqual([
      { number: 17, url: "https://github.com/acme/widgets/pull/17" },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("refreshes a tracked Auto Retry run without loading jobs", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/actions/runs/77")) {
        return response(
          rawActionsWorkflowRun(
            77,
            "acme/widgets",
            "2026-07-21T12:00:00.000Z",
            { conclusion: "failure" },
          ),
        );
      }
      throw new Error(`Unexpected tracked-run request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const run = await new GitHubService().autoRetryRun(
      "codebase-repository-1",
      "77",
      false,
    );

    expect(run.id).toBe("77");
    expect(run.jobs).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("loads an attempt-specific workflow run and read-only jobs", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/actions/runs/77/attempts/2")) {
          return response({
            ...rawActionsWorkflowRun(
              77,
              "acme/widgets",
              "2026-07-21T12:00:00.000Z",
              { conclusion: "failure" },
            ),
            run_attempt: 2,
          });
        }
        if (url.includes("/actions/runs/77/attempts/2/jobs")) {
          return response({
            total_count: 1,
            jobs: [
              {
                id: 501,
                name: "test",
                status: "completed",
                conclusion: "failure",
                html_url: "https://github.com/acme/widgets/actions/jobs/501",
                run_attempt: 2,
                steps: [],
              },
            ],
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      }),
    );

    await expect(
      new GitHubService().actionsWorkflowRunAttempt(
        "codebase-repository-1",
        "77",
        2,
      ),
    ).resolves.toMatchObject({
      workflowRunId: "77",
      runAttempt: 2,
      status: "FAILURE",
      triggeringActor: {
        login: "octocat",
        avatarUrl: "https://avatars.githubusercontent.com/u/1?v=4",
        url: "https://github.com/octocat",
      },
      jobs: [
        {
          id: "501",
          name: "test",
          runAttempt: 2,
          canRetry: false,
          retryUnavailableReason: "HISTORICAL_ATTEMPT",
        },
      ],
    });
  });

  test("skips attempt jobs when only metadata is requested", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/actions/runs/77/attempts/2")) {
        return response({
          ...rawActionsWorkflowRun(
            77,
            "acme/widgets",
            "2026-07-21T12:00:00.000Z",
          ),
          run_attempt: 2,
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      new GitHubService().actionsWorkflowRunAttempt(
        "codebase-repository-1",
        "77",
        2,
        false,
      ),
    ).resolves.toMatchObject({
      workflowRunId: "77",
      runAttempt: 2,
      jobs: [],
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("falls back to the latest branch runs when the worktree head is ahead", async () => {
    state.worktreeDetail = {
      id: "worktree-1",
      branch: "feature/APP-42",
      headSha: "local-only-sha",
      codebase: {
        repository: {
          id: "codebase-repository-1",
          canonicalOrigin: "github.com/acme/widgets",
          jiraBranchRegex: String.raw`\b([A-Z]+-\d+)\b`,
        },
      },
    };
    const latestOne = {
      ...rawActionsWorkflowRun(81, "acme/widgets", "2026-07-21T14:00:00.000Z", {
        branch: "feature/APP-42",
      }),
      head_sha: "latest-remote-sha",
    };
    const latestTwo = {
      ...rawActionsWorkflowRun(82, "acme/widgets", "2026-07-21T14:00:01.000Z", {
        branch: "feature/APP-42",
      }),
      head_sha: "latest-remote-sha",
    };
    const older = {
      ...rawActionsWorkflowRun(80, "acme/widgets", "2026-07-21T13:00:00.000Z", {
        branch: "feature/APP-42",
      }),
      head_sha: "older-remote-sha",
    };
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes("head_sha=local-only-sha")) {
        return response({ workflow_runs: [] });
      }
      if (url.includes("branch=feature%2FAPP-42")) {
        return response({ workflow_runs: [latestTwo, latestOne, older] });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      new GitHubService().worktreeWorkflowRuns("worktree-1"),
    ).resolves.toMatchObject([
      { id: "82", headSha: "latest-remote-sha", worktreeId: "worktree-1" },
      { id: "81", headSha: "latest-remote-sha", worktreeId: "worktree-1" },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("merges and paginates workflow runs across unique GitHub codebases", async () => {
    state.codebaseRepositories = [
      ...state.codebaseRepositories,
      {
        id: "codebase-repository-2",
        canonicalOrigin: "github.com/acme/platform",
        name: "platform",
        jiraBranchRegex: String.raw`\b([A-Z]+-\d+)\b`,
      },
      {
        id: "codebase-repository-3",
        canonicalOrigin: "gitlab.com/acme/ignored",
        name: "ignored",
        jiraBranchRegex: null,
      },
    ];
    state.worktrees = [
      {
        id: "worktree-old",
        branch: "feature/APP-42",
        updatedAt: new Date("2026-07-14T00:00:00.000Z"),
        codebase: { repositoryId: "codebase-repository-1" },
      },
      {
        id: "worktree-new",
        branch: "feature/APP-42",
        updatedAt: new Date("2026-07-16T00:00:00.000Z"),
        codebase: { repositoryId: "codebase-repository-1" },
      },
    ];
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes("/repos/acme/widgets/actions/runs")) {
        return response({
          total_count: 2,
          workflow_runs: [
            {
              ...rawActionsWorkflowRun(
                1,
                "acme/widgets",
                "2026-07-16T12:00:00.000Z",
                { displayTitle: "Build branch", pullRequests: [17] },
              ),
              head_repository: { full_name: "acme/widgets" },
            },
            rawActionsWorkflowRun(
              3,
              "acme/widgets",
              "2026-07-14T12:00:00.000Z",
            ),
          ],
        });
      }
      if (url.includes("/repos/acme/platform/actions/runs")) {
        return response({
          total_count: 1,
          workflow_runs: [
            rawActionsWorkflowRun(
              2,
              "acme/platform",
              "2026-07-17T12:00:00.000Z",
              { displayTitle: "APP-99 Ship platform", branch: "main" },
            ),
          ],
        });
      }
      if (url.includes("/repos/acme/platform/commits/sha-2/pulls")) {
        return response([
          { number: 23, state: "closed", merged_at: null },
          {
            number: 24,
            state: "closed",
            merged_at: "2026-07-17T13:00:00.000Z",
          },
        ]);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const service = new GitHubService();
    const firstPage = await service.actionsWorkflowRuns(null, 2);

    expect(firstPage.repositories.map((item) => item.nameWithOwner)).toEqual([
      "acme/platform",
      "acme/widgets",
    ]);
    expect(firstPage.items.map((item) => item.id)).toEqual(["2", "1"]);
    expect(firstPage.items[0]).toMatchObject({
      jiraKey: "APP-99",
      repositoryNameWithOwner: "acme/platform",
      canRetry: true,
      pullRequests: [
        {
          number: 23,
          url: "https://github.com/acme/platform/pull/23",
        },
        {
          number: 24,
          url: "https://github.com/acme/platform/pull/24",
        },
      ],
    });
    expect(firstPage.items[1]).toMatchObject({
      jiraKey: "APP-42",
      worktreeId: "worktree-new",
      pullRequests: [
        {
          number: 17,
          url: "https://github.com/acme/widgets/pull/17",
        },
      ],
    });
    expect(firstPage.hasNextPage).toBe(true);
    expect(firstPage.endCursor).toBeTruthy();

    const secondPage = await service.actionsWorkflowRuns(
      null,
      2,
      firstPage.endCursor,
    );
    expect(secondPage.items.map((item) => item.id)).toEqual(["3"]);
    expect(secondPage.hasNextPage).toBe(false);
  });

  test("batches each visible Actions PR once and omits the viewer's own login", async () => {
    const requestAuthors = vi.fn(async (variables: Record<string, unknown>) => {
      expect(variables).toEqual({
        owner0: "acme",
        name0: "widgets",
        number0: 17,
        owner1: "acme",
        name1: "widgets",
        number1: 18,
        owner2: "acme",
        name2: "widgets",
        number2: 19,
      });
      return response({
        data: {
          request0: {
            pullRequest: {
              author: { login: "another-user" },
              viewerDidAuthor: false,
            },
          },
          request1: {
            pullRequest: { author: { login: "me" }, viewerDidAuthor: true },
          },
          request2: { pullRequest: null },
        },
        errors: [{ type: "NOT_FOUND", message: "Pull request 19 not found" }],
      });
    });
    const runs = [
      rawActionsWorkflowRun(2, "acme/widgets", "2026-07-17T12:00:00Z", {
        pullRequests: [17, 18, 19],
      }),
      rawActionsWorkflowRun(1, "acme/widgets", "2026-07-16T12:00:00Z", {
        pullRequests: [17],
      }),
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes("/actions/runs")) {
          return response({ total_count: runs.length, workflow_runs: runs });
        }
        const body = JSON.parse(String(init?.body)) as {
          query: string;
          variables: Record<string, unknown>;
        };
        expect(body.query).toContain("query GitHubActionsPullRequestAuthors");
        return requestAuthors(body.variables);
      }),
    );
    const service = new GitHubService();
    const page = await service.actionsWorkflowRuns(
      null,
      2,
      null,
      null,
      null,
      "ACTIONS_PAGE",
      false,
      false,
      true,
    );

    expect(requestAuthors).toHaveBeenCalledOnce();
    expect(page.items.map((run) => run.pullRequests)).toEqual([
      [
        {
          number: 17,
          url: "https://github.com/acme/widgets/pull/17",
          otherAuthorUsername: "another-user",
        },
        {
          number: 18,
          url: "https://github.com/acme/widgets/pull/18",
          otherAuthorUsername: null,
        },
        {
          number: 19,
          url: "https://github.com/acme/widgets/pull/19",
          otherAuthorUsername: null,
        },
      ],
      [
        {
          number: 17,
          url: "https://github.com/acme/widgets/pull/17",
          otherAuthorUsername: "another-user",
        },
      ],
    ]);
  });

  test("returns Actions runs and completed author batches when a later lookup stalls", async () => {
    vi.useFakeTimers();
    const batches = Array.from({ length: 2 }, () => ({
      started: Promise.withResolvers<void>(),
      response: Promise.withResolvers<Response>(),
    }));
    const fetchAuthors = vi.fn((signal: AbortSignal | null | undefined) => {
      expect(signal).toBeInstanceOf(AbortSignal);
      const batch = batches[fetchAuthors.mock.calls.length - 1]!;
      batch.started.resolve();
      return batch.response.promise;
    });
    const runs = Array.from({ length: 17 }, (_, index) =>
      rawActionsWorkflowRun(index + 1, "acme/widgets", "2026-07-17T12:00:00Z", {
        pullRequests: [index * 3 + 1, index * 3 + 2, index * 3 + 3],
      }),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes("/actions/runs")) {
          return response({ total_count: runs.length, workflow_runs: runs });
        }
        return fetchAuthors(init?.signal);
      }),
    );
    const pending = new GitHubService().actionsWorkflowRuns(
      null,
      25,
      null,
      null,
      null,
      "ACTIONS_PAGE",
      false,
      false,
      true,
    );

    await batches[0]!.started.promise;
    await vi.advanceTimersByTimeAsync(2_000);
    batches[0]!.response.resolve(
      response({
        data: {
          request0: {
            pullRequest: {
              author: { login: "another-user" },
              viewerDidAuthor: false,
            },
          },
        },
      }),
    );
    await batches[1]!.started.promise;
    await vi.advanceTimersByTimeAsync(1_000);
    const page = await pending;
    batches[1]!.response.resolve(response({ data: {} }));

    expect(page.items).toHaveLength(runs.length);
    expect(fetchAuthors).toHaveBeenCalledTimes(2);
    expect(
      page.items
        .flatMap((run) => run.pullRequests)
        .filter((pr) => pr.otherAuthorUsername),
    ).toEqual([
      {
        number: 1,
        url: "https://github.com/acme/widgets/pull/1",
        otherAuthorUsername: "another-user",
      },
    ]);
  });

  test("isolates inaccessible workflow repositories and validates filter cursors", async () => {
    state.codebaseRepositories = [
      ...state.codebaseRepositories,
      {
        id: "codebase-repository-2",
        canonicalOrigin: "github.com/acme/private",
        name: "private",
        jiraBranchRegex: null,
      },
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.includes("/repos/acme/private/")
          ? response({ message: "Resource not accessible by token" }, 403)
          : response({ total_count: 0, workflow_runs: [] }),
      ),
    );

    const page = await new GitHubService().actionsWorkflowRuns(null, 25);
    expect(page.items).toEqual([]);
    expect(page.repositoryErrors).toEqual([
      expect.objectContaining({
        codebaseRepositoryId: "codebase-repository-2",
        nameWithOwner: "acme/private",
        message: "Resource not accessible by token",
      }),
    ]);
    await expect(
      new GitHubService().actionsWorkflowRuns(
        "codebase-repository-1",
        25,
        Buffer.from(
          JSON.stringify({
            version: 1,
            codebaseRepositoryId: null,
            consumed: {},
          }),
        ).toString("base64url"),
      ),
    ).rejects.toThrow("cursor");
  });

  test("filters workflow runs by branch and pipeline and binds pagination to the filters", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      expect(url).toContain("/repos/acme/widgets/actions/workflows/987/runs");
      expect(url).toContain("branch=feature%2FAPP-42");
      return response({
        total_count: 2,
        workflow_runs: [
          rawActionsWorkflowRun(2, "acme/widgets", "2026-07-17T12:00:00.000Z", {
            branch: "feature/APP-42",
            pullRequests: [17],
          }),
          rawActionsWorkflowRun(1, "acme/widgets", "2026-07-16T12:00:00.000Z", {
            branch: "feature/APP-42",
            pullRequests: [17],
          }),
        ],
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const service = new GitHubService();
    const page = await service.actionsWorkflowRuns(
      "codebase-repository-1",
      1,
      null,
      " feature/APP-42 ",
      " 987 ",
    );

    expect(page.items.map((item) => item.id)).toEqual(["2"]);
    expect(page.endCursor).toBeTruthy();
    await expect(
      service.actionsWorkflowRuns(
        "codebase-repository-1",
        1,
        page.endCursor,
        "feature/APP-42",
        "988",
      ),
    ).rejects.toThrow("cursor");
    await expect(
      service.actionsWorkflowRuns(null, 1, null, "feature/APP-42"),
    ).rejects.toThrow("repository");
  });

  test("keeps the latest run for each repository, workflow, event, and branch", async () => {
    state.codebaseRepositories = [
      ...state.codebaseRepositories,
      {
        id: "codebase-repository-2",
        canonicalOrigin: "github.com/acme/platform",
        name: "platform",
        jiraBranchRegex: null,
      },
    ];
    const runsByRepository = {
      widgets: [
        rawActionsWorkflowRun(10, "acme/widgets", "2026-07-20T12:00:00.000Z", {
          pullRequests: [17],
          workflowId: 100,
        }),
        rawActionsWorkflowRun(9, "acme/widgets", "2026-07-20T11:00:00.000Z", {
          pullRequests: [17],
          workflowId: 100,
        }),
        rawActionsWorkflowRun(8, "acme/widgets", "2026-07-20T10:00:00.000Z", {
          event: "push",
          pullRequests: [17],
          workflowId: 100,
        }),
        rawActionsWorkflowRun(7, "acme/widgets", "2026-07-20T09:00:00.000Z", {
          name: "Lint",
          pullRequests: [17],
          workflowId: 101,
        }),
        rawActionsWorkflowRun(6, "acme/widgets", "2026-07-20T08:00:00.000Z", {
          branch: "main",
          pullRequests: [17],
          workflowId: 100,
        }),
        rawActionsWorkflowRun(5, "acme/widgets", "2026-07-20T07:00:00.000Z", {
          branch: null,
          pullRequests: [17],
          workflowId: 100,
        }),
        rawActionsWorkflowRun(4, "acme/widgets", "2026-07-20T06:00:00.000Z", {
          branch: null,
          pullRequests: [17],
          workflowId: 100,
        }),
      ],
      platform: [
        rawActionsWorkflowRun(20, "acme/platform", "2026-07-20T13:00:00.000Z", {
          pullRequests: [18],
          workflowId: 100,
        }),
        rawActionsWorkflowRun(19, "acme/platform", "2026-07-20T05:00:00.000Z", {
          pullRequests: [18],
          workflowId: 100,
        }),
      ],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const repository = url.includes("/acme/platform/")
          ? "platform"
          : "widgets";
        const runs = runsByRepository[repository];
        return response({ total_count: runs.length, workflow_runs: runs });
      }),
    );

    const page = await new GitHubService().actionsWorkflowRuns(
      null,
      25,
      null,
      null,
      null,
      "ACTIONS_PAGE",
      true,
    );

    expect(page.items.map((item) => item.id)).toEqual([
      "20",
      "10",
      "8",
      "7",
      "6",
      "5",
    ]);
    expect(page.hasNextPage).toBe(false);
  });

  test("carries latest-only groups across GitHub pages and rejects cursor mode changes", async () => {
    const duplicateRuns = Array.from({ length: 100 }, (_, index) =>
      rawActionsWorkflowRun(
        200 - index,
        "acme/widgets",
        new Date(Date.UTC(2026, 6, 20, 12, 0, -index)).toISOString(),
        { pullRequests: [17], workflowId: 100 },
      ),
    );
    const runs = [
      ...duplicateRuns,
      rawActionsWorkflowRun(75, "acme/widgets", "2026-07-20T11:00:00.000Z", {
        event: "push",
        pullRequests: [17],
        workflowId: 100,
      }),
      rawActionsWorkflowRun(74, "acme/widgets", "2026-07-20T10:00:00.000Z", {
        name: "Lint",
        pullRequests: [17],
        workflowId: 101,
      }),
      rawActionsWorkflowRun(73, "acme/widgets", "2026-07-20T09:00:00.000Z", {
        branch: "main",
        pullRequests: [17],
        workflowId: 100,
      }),
      rawActionsWorkflowRun(72, "acme/widgets", "2026-07-20T08:00:00.000Z", {
        branch: null,
        pullRequests: [17],
        workflowId: 100,
      }),
      rawActionsWorkflowRun(71, "acme/widgets", "2026-07-20T07:00:00.000Z", {
        branch: null,
        pullRequests: [17],
        workflowId: 100,
      }),
    ];
    const fetchMock = vi.fn(async (url: string) => {
      const page = Number(new URL(url).searchParams.get("page") ?? 1);
      const start = (page - 1) * 100;
      return response({
        total_count: runs.length,
        workflow_runs: runs.slice(start, start + 100),
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const service = new GitHubService();

    const firstPage = await service.actionsWorkflowRuns(
      "codebase-repository-1",
      2,
      null,
      null,
      null,
      "ACTIONS_PAGE",
      true,
    );
    expect(firstPage.items.map((item) => item.id)).toEqual(["200"]);
    expect(fetchMock.mock.calls.some(([url]) => url.includes("page=2"))).toBe(
      false,
    );

    const secondPage = await service.actionsWorkflowRuns(
      "codebase-repository-1",
      2,
      firstPage.endCursor,
      null,
      null,
      "ACTIONS_PAGE",
      true,
    );
    expect(secondPage.items.map((item) => item.id)).toEqual(["75", "74"]);

    const thirdPage = await service.actionsWorkflowRuns(
      "codebase-repository-1",
      2,
      secondPage.endCursor,
      null,
      null,
      "ACTIONS_PAGE",
      true,
    );
    expect(thirdPage.items.map((item) => item.id)).toEqual(["73", "72"]);
    expect(thirdPage.hasNextPage).toBe(true);
    const lastPage = await service.actionsWorkflowRuns(
      "codebase-repository-1",
      2,
      thirdPage.endCursor,
      null,
      null,
      "ACTIONS_PAGE",
      true,
    );
    expect(lastPage.items).toEqual([]);
    expect(lastPage.hasNextPage).toBe(false);
    await expect(
      service.actionsWorkflowRuns(
        "codebase-repository-1",
        2,
        firstPage.endCursor,
      ),
    ).rejects.toThrow("cursor");
  });

  test("loads workflow jobs through the PAT and reserves retries for the App", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      expect(url).toContain("/actions/runs/44/jobs");
      return response({
        total_count: 1,
        jobs: [
          {
            id: 441,
            name: "test",
            status: "completed",
            conclusion: "failure",
            html_url: "https://github.com/acme/widgets/actions/runs/44/job/441",
            steps: [
              {
                number: 1,
                name: "Run tests",
                status: "completed",
                conclusion: "failure",
              },
            ],
          },
        ],
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const service = new GitHubService();
    await expect(
      service.actionsWorkflowJobs("codebase-repository-1", "44"),
    ).resolves.toEqual([
      expect.objectContaining({
        id: "441",
        status: "FAILURE",
        canRetry: true,
        steps: [{ number: 1, name: "Run tests", status: "FAILURE" }],
      }),
    ]);
    expect(appClient.listJobs).not.toHaveBeenCalled();
    expect(cacheClient.recordRestCall).toHaveBeenCalledWith(
      expect.objectContaining({
        authentication: "PAT",
        method: "GET",
        endpoint: expect.stringContaining("/actions/runs/44/jobs"),
        operation: GITHUB_REST_OPERATIONS.actions.listJobsForWorkflowRun,
        statusCode: 200,
      }),
    );

    state.appSettings = null;
    const jobs = await service.actionsWorkflowJobs(
      "codebase-repository-1",
      "44",
    );
    expect(jobs[0]).toMatchObject({
      canRetry: false,
      retryUnavailableReason: "GITHUB_APP_NOT_CONFIGURED",
    });
  });

  test("coalesces concurrent REST reads without retaining settled results", async () => {
    const pending = Promise.withResolvers<Response>();
    const fetchMock = vi
      .fn()
      .mockReturnValueOnce(pending.promise)
      .mockImplementation(async () => response({ total_count: 0, jobs: [] }));
    vi.stubGlobal("fetch", fetchMock);
    const service = new GitHubService();
    const first = service.actionsWorkflowJobs("codebase-repository-1", "44");
    const second = service.actionsWorkflowJobs("codebase-repository-1", "44");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    pending.resolve(response({ total_count: 0, jobs: [] }));
    expect(await Promise.all([first, second])).toEqual([[], []]);
    expect(cacheClient.recordRestCall).toHaveBeenCalledOnce();
    await service.actionsWorkflowJobs("codebase-repository-1", "44");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("keeps REST flights isolated across credentials and invalidation", async () => {
    const flights = Array.from({ length: 3 }, () =>
      Promise.withResolvers<Response>(),
    );
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(() => flights[0].promise)
      .mockImplementationOnce(() => flights[1].promise)
      .mockImplementationOnce(() => flights[2].promise);
    vi.stubGlobal("fetch", fetchMock);
    const service = new GitHubService();
    const first = service.actionsWorkflowJobs("codebase-repository-1", "44");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    state.apiToken = "replacement-test-token";
    const second = service.actionsWorkflowJobs("codebase-repository-1", "44");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await service.clearCache();
    const third = service.actionsWorkflowJobs("codebase-repository-1", "44");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    flights[0].resolve(response({ total_count: 0, jobs: [] }));
    flights[1].resolve(response({ total_count: 0, jobs: [] }));
    await Promise.all([first, second]);
    const fourth = service.actionsWorkflowJobs("codebase-repository-1", "44");
    // Let the public method read its fixture credentials before settling the
    // remaining response; an older flight must not remove the current one.
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(fetchMock).toHaveBeenCalledTimes(3);
    flights[2].resolve(response({ total_count: 0, jobs: [] }));
    await Promise.all([third, fourth]);
  });

  test("clears failed REST flights so the next reader can recover", async () => {
    const pending = Promise.withResolvers<Response>();
    const fetchMock = vi
      .fn()
      .mockReturnValueOnce(pending.promise)
      .mockImplementation(async () => response({ total_count: 0, jobs: [] }));
    vi.stubGlobal("fetch", fetchMock);
    const service = new GitHubService();
    const readers = Promise.allSettled([
      service.actionsWorkflowJobs("codebase-repository-1", "44"),
      service.actionsWorkflowJobs("codebase-repository-1", "44"),
    ]);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    pending.reject(new Error("secret-token failed"));
    const outcomes = await readers;
    expect(outcomes.every((outcome) => outcome.status === "rejected")).toBe(
      true,
    );
    expect(outcomes[0]).toMatchObject({
      reason: new Error("[REDACTED] failed"),
    });
    await service.actionsWorkflowJobs("codebase-repository-1", "44");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("looks up fallback pull request associations once per repository/SHA across worker batches", async () => {
    const runs = Array.from({ length: 7 }, (_, index) => ({
      ...rawActionsWorkflowRun(
        index + 1,
        "acme/widgets",
        "2026-07-21T12:00:00.000Z",
      ),
      head_sha: "shared-sha",
    }));
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes("/actions/runs?"))
        return response({ total_count: runs.length, workflow_runs: runs });
      if (url.includes("/commits/shared-sha/pulls?"))
        return response([{ number: 17 }]);
      throw new Error(`Unexpected association request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const result = await new GitHubService().actionsWorkflowRuns(
      "codebase-repository-1",
      10,
    );
    expect(result.items).toHaveLength(7);
    expect(
      result.items.every((item) => item.pullRequests[0]?.number === 17),
    ).toBe(true);
    expect(
      fetchMock.mock.calls.filter(([url]) => url.includes("/commits/")),
    ).toHaveLength(1);
  });

  test("deduplicates Mine results, normalizes badges, parses Jira, and paginates unresolved threads", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        query: string;
        variables: Record<string, unknown>;
      };
      if (body.query.includes("query GitHubViewer")) {
        return response({
          data: {
            viewer: {
              login: "octocat",
              name: "Octo Cat",
              avatarUrl: "https://avatars.example/octocat",
              url: "https://github.com/octocat",
            },
          },
        });
      }
      if (body.query.includes("GitHubPullRequestReviewThreads")) {
        return response({
          data: {
            node: {
              reviewThreads: {
                nodes: [{ isResolved: false }],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        });
      }
      if (body.query.includes("GitHubPullRequestSearch")) {
        return response({
          data: aliasedSearchData(body.variables, (searchQuery) => {
            const authored =
              searchQuery.includes("author:") &&
              !searchQuery.includes("-author:");
            return {
              nodes: authored
                ? [
                    rawPullRequest("pull-request-1", "APP-42 Add API", {
                      hasMoreThreads: true,
                      pipeline: "SUCCESS",
                      reviewDecision: "APPROVED",
                      requestedReviewerCount: 2,
                    }),
                  ]
                : [
                    rawPullRequest("pull-request-1", "APP-42 Add API", {
                      hasMoreThreads: true,
                      pipeline: "SUCCESS",
                      reviewDecision: "APPROVED",
                      requestedReviewerCount: 2,
                    }),
                    rawPullRequest("pull-request-2", "Maintenance"),
                  ],
              pageInfo: { hasNextPage: false, endCursor: null },
            };
          }),
        });
      }
      throw new Error(`Unexpected query: ${body.query}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await new GitHubService().pullRequests("MINE");

    expect(result.truncated).toBe(false);
    expect(result.items).toHaveLength(2);
    expect(result.items[0]).toMatchObject({
      id: "pull-request-1",
      jiraKey: "APP-42",
      labels: ["backend"],
      pipelineStatus: "SUCCESS",
      pipelines: [
        {
          id: "check-suite-1",
          name: "CI",
          status: "SUCCESS",
          url: "https://github.com/acme/widgets/actions/runs/1",
          checkSuiteId: "check-suite-1",
          canRetry: true,
        },
      ],
      reviewDecision: "APPROVED",
      requestedReviewerCount: 2,
      unresolvedReviewThreadCount: 2,
    });
    expect(result.items[1]).toMatchObject({
      jiraKey: null,
      pipelineStatus: "NONE",
      reviewDecision: "NONE",
      requestedReviewerCount: 0,
    });
    const authorizationHeaders = fetchMock.mock.calls.map(
      ([, init]) => (init?.headers as Record<string, string>).authorization,
    );
    expect(
      authorizationHeaders.every((value) => value === "Bearer secret-token"),
    ).toBe(true);
  });

  test("loads all, closed, and merged pull requests for search and repository views", async () => {
    const searchQueries: string[] = [];
    const repositoryStates: unknown[] = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        query: string;
        variables: Record<string, unknown>;
      };
      if (body.query.includes("query GitHubViewer")) {
        return response({
          data: {
            viewer: {
              login: "octocat",
              name: "Octo Cat",
              avatarUrl: "https://avatars.example/octocat",
              url: "https://github.com/octocat",
            },
          },
        });
      }
      if (body.query.includes("GitHubPullRequestSearch")) {
        const query = String(body.variables.query);
        searchQueries.push(query);
        const merged = query.includes("is:merged");
        return response({
          data: {
            search: {
              nodes: [
                rawPullRequest(
                  merged ? "pull-request-2" : "pull-request-1",
                  merged ? "Merged change" : "Closed change",
                  {
                    state: merged ? "MERGED" : "CLOSED",
                    mergedAt: merged ? "2026-07-15T00:00:00.000Z" : null,
                  },
                ),
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        });
      }
      if (body.query.includes("GitHubRepositoryPullRequests")) {
        repositoryStates.push(body.variables.states);
        const merged =
          (body.variables.states as string[] | undefined)?.[0] === "MERGED";
        return response({
          data: {
            repository: {
              pullRequests: {
                nodes: [
                  rawPullRequest(
                    merged ? "pull-request-2" : "pull-request-1",
                    merged ? "Merged change" : "Closed change",
                    {
                      state: merged ? "MERGED" : "CLOSED",
                      mergedAt: merged ? "2026-07-15T00:00:00.000Z" : null,
                    },
                  ),
                ],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        });
      }
      throw new Error(`Unexpected query: ${body.query}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const service = new GitHubService();
    const closedSearch = await service.pullRequests("REVIEW_REQUESTED", null, {
      state: "CLOSED",
    });
    const mergedSearch = await service.pullRequests("REVIEW_REQUESTED", null, {
      state: "MERGED",
    });
    const allSearch = await service.pullRequests("REVIEW_REQUESTED", null, {
      state: "ALL",
    });
    const closedRepository = await service.pullRequests(
      "REPOSITORY",
      "local-repository-1",
      { state: "CLOSED" },
    );
    const mergedRepository = await service.pullRequests(
      "REPOSITORY",
      "local-repository-1",
      { state: "MERGED" },
    );
    const allRepository = await service.pullRequests(
      "REPOSITORY",
      "local-repository-1",
      { state: "ALL" },
    );

    expect(searchQueries).toEqual([
      "is:pr is:closed is:unmerged review-requested:@me sort:updated-desc",
      "is:pr is:merged review-requested:@me sort:updated-desc",
      "is:pr review-requested:@me sort:updated-desc",
    ]);
    expect(repositoryStates).toEqual([
      ["CLOSED"],
      ["MERGED"],
      ["OPEN", "CLOSED", "MERGED"],
    ]);
    expect(closedSearch.items[0]?.state).toBe("CLOSED");
    expect(mergedSearch.items[0]?.state).toBe("MERGED");
    expect(allSearch.items[0]?.state).toBe("CLOSED");
    expect(closedRepository.items[0]?.state).toBe("CLOSED");
    expect(mergedRepository.items[0]?.state).toBe("MERGED");
    expect(allRepository.items[0]?.state).toBe("CLOSED");
  });

  test.each(["MINE", "REVIEW_REQUESTED"] as const)(
    "narrows %s searches by repository and binds pagination to that filter",
    async (scope) => {
      const queries: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body)) as {
            query: string;
            variables: Record<string, unknown>;
          };
          if (body.query.includes("query GitHubViewer"))
            return response({
              data: {
                viewer: {
                  login: "octocat",
                  name: "Octo Cat",
                  avatarUrl: "https://avatars.example/octocat",
                  url: "https://github.com/octocat",
                },
              },
            });
          if (body.query.includes("GitHubPullRequestSearch"))
            return response({
              data: aliasedSearchData(body.variables, (query) => {
                queries.push(query);
                return {
                  nodes: query.includes("-author:@me")
                    ? []
                    : [
                        rawPullRequest("filtered-1", "Newer"),
                        rawPullRequest("filtered-2", "Older"),
                      ],
                  pageInfo: { hasNextPage: false, endCursor: null },
                };
              }),
            });
          throw new Error(`Unexpected query: ${body.query}`);
        }),
      );
      const service = new GitHubService();
      const first = await service.pullRequests(scope, "local-repository-1", {
        first: 1,
      });
      expect(first.hasNextPage).toBe(true);
      const next = await service.pullRequests(scope, "local-repository-1", {
        first: 1,
        after: first.endCursor,
      });
      expect(first.items[0]?.id).toBe("filtered-1");
      expect(next.items[0]?.id).toBe("filtered-2");
      expect(
        queries.every(
          (query) =>
            query.includes("repo:acme/widgets") && query.includes("is:open"),
        ),
      ).toBe(true);
      if (scope === "MINE") {
        expect(
          queries.some(
            (query) =>
              query.includes("author:@me") && !query.includes("-author:@me"),
          ),
        ).toBe(true);
        expect(
          queries.some(
            (query) =>
              query.includes("assignee:@me") && query.includes("-author:@me"),
          ),
        ).toBe(true);
      } else
        expect(
          queries.every((query) => query.includes("review-requested:@me")),
        ).toBe(true);
      await expect(
        service.pullRequests(scope, null, { after: first.endCursor }),
      ).rejects.toThrow("pagination cursor is invalid");
      await expect(service.pullRequests(scope, "missing")).rejects.toThrow(
        "Managed repository was not found",
      );
    },
  );

  test("paginates repository pull requests with a filter-specific cursor", async () => {
    const repositoryQueries: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as {
          query: string;
          variables: Record<string, unknown>;
        };
        if (!body.query.includes("GitHubRepositoryPullRequests")) {
          throw new Error(`Unexpected query: ${body.query}`);
        }
        repositoryQueries.push(body.variables);
        return response({
          data: {
            repository: {
              pullRequests: {
                nodes: [
                  rawPullRequest("pull-request-1", "Newest merged change", {
                    state: "MERGED",
                    mergedAt: "2026-07-15T00:00:00.000Z",
                  }),
                  rawPullRequest("pull-request-2", "Older merged change", {
                    state: "MERGED",
                    mergedAt: "2026-07-14T00:00:00.000Z",
                  }),
                ],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        });
      }),
    );

    const service = new GitHubService();
    const firstPage = await service.pullRequests(
      "REPOSITORY",
      "local-repository-1",
      { state: "MERGED", first: 1 },
    );
    expect(firstPage.items.map((item) => item.id)).toEqual(["pull-request-1"]);
    expect(firstPage.hasNextPage).toBe(true);
    expect(firstPage.endCursor).toBeTruthy();

    const secondPage = await service.pullRequests(
      "REPOSITORY",
      "local-repository-1",
      { state: "MERGED", first: 1, after: firstPage.endCursor },
    );
    expect(secondPage.items.map((item) => item.id)).toEqual(["pull-request-2"]);
    expect(secondPage.hasNextPage).toBe(false);
    expect(secondPage.endCursor).toBeNull();
    expect(repositoryQueries).toEqual([
      expect.objectContaining({ states: ["MERGED"], after: null }),
      expect.objectContaining({ states: ["MERGED"], after: null }),
    ]);
    await expect(
      service.pullRequests("REPOSITORY", "local-repository-1", {
        state: "CLOSED",
        first: 1,
        after: firstPage.endCursor,
      }),
    ).rejects.toThrow("cursor");
  });

  test("merges and paginates Mine search streams newest-first", async () => {
    const searchQueries: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as {
          query: string;
          variables: Record<string, unknown>;
        };
        if (body.query.includes("query GitHubViewer")) {
          return response({
            data: {
              viewer: {
                login: "octocat",
                name: "Octo Cat",
                avatarUrl: "https://avatars.example/octocat",
                url: "https://github.com/octocat",
              },
            },
          });
        }
        if (body.query.includes("GitHubPullRequestSearch")) {
          return response({
            data: aliasedSearchData(body.variables, (query) => {
              searchQueries.push(query);
              const authored = !query.includes("-author:");
              return {
                nodes: [
                  rawPullRequest(
                    authored ? "pull-request-1" : "pull-request-2",
                    authored ? "Authored change" : "Assigned change",
                  ),
                ],
                pageInfo: { hasNextPage: false, endCursor: null },
              };
            }),
          });
        }
        throw new Error(`Unexpected query: ${body.query}`);
      }),
    );

    const service = new GitHubService();
    const firstPage = await service.pullRequests("MINE", null, { first: 1 });
    const secondPage = await service.pullRequests("MINE", null, {
      first: 1,
      after: firstPage.endCursor,
    });

    expect(firstPage.items.map((item) => item.id)).toEqual(["pull-request-1"]);
    expect(firstPage.hasNextPage).toBe(true);
    expect(secondPage.items.map((item) => item.id)).toEqual(["pull-request-2"]);
    expect(secondPage.hasNextPage).toBe(false);
    expect(searchQueries).toEqual([
      "is:pr is:open assignee:@me -author:@me sort:updated-desc",
      "is:pr is:open author:@me sort:updated-desc",
      "is:pr is:open assignee:@me -author:@me sort:updated-desc",
    ]);
  });

  test("loads every linked PR scope, deduplicates, paginates, and normalizes review threads", async () => {
    const firstThread = rawReviewThread("thread-1", { author: "octocat" });
    const secondThread = rawReviewThread("thread-2", {
      createdAt: "2026-07-16T00:00:00.000Z",
      hasMoreComments: true,
    });
    const reviewPullRequest = {
      id: "review-pull-request-1",
      number: 21,
      title: "Review pull request 21",
      url: "https://github.com/acme/widgets/pull/21",
      updatedAt: "2026-07-16T00:00:00.000Z",
      repository: { nameWithOwner: "acme/widgets" },
      reviewThreads: {
        nodes: [firstThread],
        pageInfo: { hasNextPage: true, endCursor: "thread-cursor" },
      },
    };
    const emptyPullRequest = {
      id: "review-pull-request-2",
      number: 22,
      title: "Review pull request 22",
      url: "https://github.com/acme/widgets/pull/22",
      updatedAt: "2026-07-15T00:00:00.000Z",
      repository: { nameWithOwner: "acme/widgets" },
      reviewThreads: {
        nodes: [],
        pageInfo: { hasNextPage: false, endCursor: null },
      },
    };
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        query: string;
        variables: Record<string, unknown>;
      };
      if (body.query.includes("query GitHubViewer")) {
        return response({
          data: {
            viewer: {
              login: "octocat",
              name: "Octo Cat",
              avatarUrl: "https://avatars.example/octocat",
              url: "https://github.com/octocat",
            },
          },
        });
      }
      if (body.query.includes("GitHubReviewThreadPullRequestSearch")) {
        return response({
          data: {
            viewer: { login: "octocat" },
            ...aliasedSearchData(body.variables, (query) => ({
              nodes: query.includes("author:")
                ? [reviewPullRequest]
                : [reviewPullRequest, emptyPullRequest],
              pageInfo: { hasNextPage: false, endCursor: null },
            })),
          },
        });
      }
      if (body.query.includes("GitHubReviewThreadDetails")) {
        return response({
          data: {
            nodes: [reviewPullRequest, emptyPullRequest].map((pullRequest) => ({
              id: pullRequest.id,
              reviewThreads: pullRequest.reviewThreads,
            })),
          },
        });
      }
      if (body.query.includes("GitHubPullRequestReviewThreadDetails")) {
        return response({
          data: {
            node: {
              reviewThreads: {
                nodes: [secondThread],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        });
      }
      if (body.query.includes("GitHubReviewThreadComments")) {
        return response({
          data: {
            node: {
              comments: {
                nodes: [
                  {
                    id: "thread-2-reply",
                    body: "Reply",
                    bodyText: "Reply",
                    bodyHTML: "<p>Reply</p>",
                    url: "https://github.com/acme/widgets/pull/21#discussion_r2",
                    author: null,
                    createdAt: "2026-07-16T01:00:00.000Z",
                    updatedAt: "2026-07-16T01:00:00.000Z",
                    replyTo: { id: "thread-2-root" },
                  },
                ],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        });
      }
      throw new Error(`Unexpected query: ${body.query}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await new GitHubService().reviewThreads();

    expect(result).toMatchObject({
      viewerLogin: "octocat",
      truncated: false,
      pullRequests: [
        { id: "review-pull-request-1", number: 21 },
        { id: "review-pull-request-2", number: 22 },
      ],
    });
    expect(result.threads.map((thread) => thread.id)).toEqual([
      "thread-2",
      "thread-1",
    ]);
    expect(result.threads[0]).toMatchObject({
      path: "src/index.ts",
      line: 12,
      startLine: 10,
      rootComment: { bodyHtml: "<p>Root thread-2</p>" },
      replies: [{ id: "thread-2-reply", author: null }],
      pullRequest: {
        repositoryNameWithOwner: "acme/widgets",
        number: 21,
      },
    });
    const searchQueries = fetchMock.mock.calls.flatMap(([, init]) => {
      const body = JSON.parse(String(init?.body)) as {
        query: string;
        variables: Record<string, unknown>;
      };
      return body.query.includes("GitHubReviewThreadPullRequestSearch")
        ? Object.entries(body.variables)
            .filter(([key]) => /^query\d+$/.test(key))
            .map(([, query]) => String(query))
        : [];
    });
    expect(searchQueries).toHaveLength(4);
    expect(searchQueries).toEqual(
      expect.arrayContaining([
        "is:pr is:open author:@me sort:updated-desc",
        "is:pr is:open assignee:@me sort:updated-desc",
        "is:pr is:open review-requested:@me sort:updated-desc",
        "is:pr is:open repo:acme/widgets sort:updated-desc",
      ]),
    );
  });

  test("replies with exact Markdown and resolves or reopens review threads", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        query: string;
        variables: Record<string, unknown>;
      };
      if (body.query.includes("ReplyToGitHubReviewThread")) {
        return response({
          data: {
            addPullRequestReviewThreadReply: {
              comment: {
                ...rawReviewThread("thread-1").comments.nodes[0],
                id: "reply-1",
                body: String(body.variables.body),
                bodyText: "Indented reply",
                bodyHTML: "<p>Indented reply</p>",
                replyTo: { id: "thread-1-root" },
              },
            },
          },
        });
      }
      const resolved = body.query.includes("ResolveGitHubReviewThread");
      if (resolved || body.query.includes("ReopenGitHubReviewThread")) {
        const field = resolved
          ? "resolveReviewThread"
          : "unresolveReviewThread";
        return response({
          data: {
            [field]: {
              thread: {
                id: "thread-1",
                isResolved: resolved,
                viewerCanResolve: !resolved,
                viewerCanUnresolve: resolved,
                resolvedBy: resolved
                  ? {
                      login: "octocat",
                      avatarUrl: "https://avatars.example/octocat",
                      url: "https://github.com/octocat",
                    }
                  : null,
              },
            },
          },
        });
      }
      throw new Error(`Unexpected query: ${body.query}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const service = new GitHubService();

    await expect(
      service.replyToReviewThread("thread-1", "  Indented reply  "),
    ).resolves.toMatchObject({ id: "reply-1", body: "  Indented reply  " });
    await expect(
      service.replyToReviewThread("thread-1", "   "),
    ).rejects.toThrow("reply");
    await expect(
      service.setReviewThreadResolved("thread-1", true),
    ).resolves.toMatchObject({ id: "thread-1", isResolved: true });
    await expect(
      service.setReviewThreadResolved("thread-1", false),
    ).resolves.toMatchObject({ id: "thread-1", isResolved: false });
    expect(
      fetchMock.mock.calls.some(([, init]) =>
        String(init?.body).includes('"body":"  Indented reply  "'),
      ),
    ).toBe(true);
  });

  test("hydrates workflow jobs for pull request list queries that request them", async () => {
    state.appSettings = null;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/actions/runs/1/jobs")) {
        return response({
          total_count: 1,
          jobs: [
            {
              id: 11,
              name: "test",
              status: "completed",
              conclusion: "failure",
              html_url: "https://github.com/acme/widgets/actions/runs/1/job/11",
              steps: [
                {
                  number: 1,
                  name: "Set up job",
                  status: "completed",
                  conclusion: "success",
                },
                {
                  number: 2,
                  name: "Run tests",
                  status: "completed",
                  conclusion: "failure",
                },
              ],
            },
          ],
        });
      }
      const body = JSON.parse(String(init?.body)) as { query: string };
      if (body.query.includes("query GitHubRepositoryPullRequests")) {
        return response({
          data: {
            repository: {
              pullRequests: {
                nodes: [
                  rawPullRequest("pull-request-1", "APP-42 Add API", {
                    pipeline: "FAILURE",
                  }),
                ],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        });
      }
      throw new Error(`Unexpected query: ${body.query}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await new GitHubService().pullRequests(
      "REPOSITORY",
      "local-repository-1",
      { includePipelineJobs: true },
    );

    expect(result.items[0]?.pipelines[0]?.jobs).toEqual([
      expect.objectContaining({
        id: "11",
        name: "test",
        status: "FAILURE",
        canRetry: false,
        steps: [
          expect.objectContaining({ name: "Set up job", status: "SUCCESS" }),
          expect.objectContaining({ name: "Run tests", status: "FAILURE" }),
        ],
      }),
    ]);
    expect(appClient.listJobs).not.toHaveBeenCalled();
    expect(
      (
        fetchMock.mock.calls.find(([url]) =>
          url.includes("/actions/runs/1/jobs"),
        )?.[1]?.headers as Record<string, string>
      ).authorization,
    ).toBe("Bearer secret-token");
  });

  test("discovers open pull requests through exact refs and deduplicates branches", async () => {
    const publish = vi.spyOn(agentEventBus, "publish");
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        query: string;
        variables: Record<string, unknown>;
      };
      expect(body.query).toContain("query GitHubWorktreePullRequests");
      expect(body.query).toContain("ref(qualifiedName: $branch0)");
      expect(body.query).toContain("associatedPullRequests");
      expect(body.query).not.toContain("pullRequests(first:");
      expect(body.variables).toMatchObject({
        owner: "acme",
        name: "widgets",
        branch0: "refs/heads/feature/app-42",
      });
      return response({
        data: {
          repository: {
            branch0: {
              associatedPullRequests: {
                nodes: [rawPullRequest("pull-request-1", "APP-42 exact ref")],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await new GitHubService().pullRequestsForBranches(
      "github.com/acme/widgets",
      ["feature/app-42", "feature/app-42", "  feature/app-42  "],
      { requestSource: "WORKTREES" },
    );

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(result.get("feature/app-42")).toMatchObject({
      id: "pull-request-1",
      headRefName: "feature/app-42",
    });
    expect(publish).toHaveBeenCalledWith(
      GITHUB_PULL_REQUEST_OBSERVED_TOPIC,
      expect.objectContaining({ id: "pull-request-1" }),
    );
  });

  test("publishes cached worktree heads with their original fetch time and canonical pipeline status", async () => {
    const publish = vi.spyOn(agentEventBus, "publish");
    const service = new GitHubService();
    const fetchedAt = new Date("2026-07-15T01:00:00Z");
    const pr = {
      ...rawPullRequest("pr", "Run CI again", { pipeline: "SUCCESS" }),
      headRefOid: "new-head",
      isDraft: false,
    };
    cacheClient.query.mockResolvedValueOnce({
      fetchedAt,
      data: { nodes: [pr] },
    });
    const snapshot = {
      repositoryGithubId: pr.repository.id,
      repositoryNameWithOwner: pr.repository.nameWithOwner,
      repositoryUrl: pr.repository.url,
      headSha: pr.headRefOid,
      pipelineStatus: "PENDING" as const,
      pipelines: [],
      revision: 8,
      updatedAt: "2026-07-15T01:02:00Z",
    };
    vi.spyOn(service.pipelineStatus, "observeSnapshot").mockResolvedValueOnce({
      snapshot,
      changedPipeline: null,
    });

    const statuses = await service.pullRequestLiveStatuses([pr.id]);
    expect(statuses.get(pr.id)).toMatchObject({
      headFetchedAt: fetchedAt.getTime(),
      pipelineStatus: "PENDING",
      pipelineRevision: 8,
    });
    expect(publish).toHaveBeenCalledWith(GITHUB_PULL_REQUEST_OBSERVED_TOPIC, {
      id: pr.id,
      fetchedAt: fetchedAt.getTime(),
      updatedAt: pr.updatedAt,
      snapshot,
      reviewDecision: "NONE",
      isDraft: false,
      state: "OPEN",
    });
  });

  test("loads the opener and live operational fields for stored pull request node ids", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        query: string;
        variables: Record<string, unknown>;
      };
      expect(body.query).toContain("query GitHubWorktreePullRequestStatuses");
      expect(body.query).toMatch(
        /reviewRequests\(first:\s*1\)\s*{\s*totalCount\s*}/,
      );
      expect(body.query).toContain("nodes(ids: $ids)");
      expect(body.query).toMatch(/author\s*{\s*login\s*}/);
      expect(body.query).not.toContain("title");
      expect(body.variables).toEqual({ ids: ["pull-request-1"] });
      return response({
        data: {
          nodes: [
            rawPullRequest("pull-request-1", "ignored", {
              author: "another-user",
              pipeline: "SUCCESS",
              reviewDecision: "APPROVED",
              requestedReviewerCount: 1,
            }),
          ],
        },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await new GitHubService().pullRequestLiveStatuses(
      ["pull-request-1", "pull-request-1"],
      { requestSource: "WORKTREES" },
    );

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(result.get("pull-request-1")).toMatchObject({
      id: "pull-request-1",
      authorLogin: "another-user",
      pipelineStatus: "SUCCESS",
      reviewDecision: "APPROVED",
      requestedReviewerCount: 1,
      unresolvedReviewThreadCount: 1,
      state: "OPEN",
    });
  });

  test("requires credentials and redacts a token echoed by GitHub", async () => {
    state.apiToken = null;
    await expect(new GitHubService().testConnection()).rejects.toThrow(
      "not configured",
    );

    state.apiToken = "secret-token";
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          response({ errors: [{ message: "bad secret-token" }] }),
        ),
    );
    await expect(new GitHubService().testConnection()).rejects.toThrow(
      "bad [REDACTED]",
    );
  });

  test("reruns an installed GitHub Actions workflow without a managed repository", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/actions/runs/1/jobs")) {
        return response({
          total_count: 1,
          jobs: [
            {
              id: 11,
              name: "test",
              status: "completed",
              conclusion: "failure",
              html_url: "https://github.com/acme/widgets/actions/runs/1/job/11",
              steps: [
                {
                  number: 1,
                  name: "Set up job",
                  status: "completed",
                  conclusion: "success",
                },
                {
                  number: 2,
                  name: "Run tests",
                  status: "completed",
                  conclusion: "failure",
                },
              ],
            },
          ],
        });
      }
      const body = JSON.parse(String(init?.body)) as {
        query: string;
        variables: Record<string, unknown>;
      };
      if (body.query.includes("query GitHubPullRequestDetail")) {
        return response({
          data: {
            repository: {
              pullRequest: {
                ...rawPullRequest("pull-request-1", "APP-42 Add API", {
                  pipeline: "SUCCESS",
                  reviewDecision: "APPROVED",
                }),
                body: "Detailed description",
                bodyHTML: "<p>Detailed description</p>",
                author: {
                  login: "octocat",
                  avatarUrl: "https://avatars.example/octocat",
                  url: "https://github.com/octocat",
                },
                assignees: {
                  nodes: [],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
                reviewThreads: {
                  nodes: [],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
                baseRefName: "main",
                headRefName: "feature/app-42",
                state: "OPEN",
                isDraft: false,
                mergeable: "MERGEABLE",
                additions: 20,
                deletions: 5,
                changedFiles: 3,
                commits: { totalCount: 2 },
                mergedAt: null,
              },
            },
          },
        });
      }
      if (
        body.query.includes("query GitHubRetryPipelineCheckSuite") ||
        body.query.includes("query GitHubRetryWorkflowJobCheckSuite")
      ) {
        return response({
          data: {
            node: {
              id: "check-suite-1",
              status: "COMPLETED",
              conclusion: "FAILURE",
              url: "https://github.com/acme/widgets/checks",
              app: { name: "GitHub Actions", slug: "github-actions" },
              repository: {
                id: "repository-1",
                name: "widgets",
                owner: { login: "acme" },
              },
              workflowRun: {
                databaseId: "987",
                url: "https://github.com/acme/widgets/actions/runs/987",
                runNumber: 1,
                workflow: { name: "CI" },
              },
            },
          },
        });
      }
      throw new Error(`Unexpected query: ${body.query}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      new GitHubService().pullRequest("acme", "widgets", 17),
    ).resolves.toMatchObject({
      body: "Detailed description",
      bodyHtml: "<p>Detailed description</p>",
      reviewThreads: [],
      author: { login: "octocat" },
      baseRefName: "main",
      headRefName: "feature/app-42",
      changedFiles: 3,
      commitCount: 2,
      pipelines: [
        {
          name: "CI",
          status: "SUCCESS",
          jobs: [
            {
              id: "11",
              name: "test",
              status: "FAILURE",
              canRetry: true,
              steps: [
                { number: 1, name: "Set up job", status: "SUCCESS" },
                { number: 2, name: "Run tests", status: "FAILURE" },
              ],
            },
          ],
        },
      ],
    });
    expect(appClient.listJobs).toHaveBeenCalledWith(
      expect.objectContaining({ appId: "123", installationId: "456" }),
      {
        owner: "acme",
        repository: "widgets",
        workflowRunId: "1",
        requestSource: "PULL_REQUEST_DETAILS",
      },
    );
    state.repositories = [];
    await expect(
      new GitHubService().retryPipeline(
        "repository-1",
        "check-suite-1",
        "ACTIONS_PAGE",
        {
          actor: "control-plane",
          ipAddress: "127.0.0.1",
        },
      ),
    ).resolves.toMatchObject({
      id: "check-suite-1",
      name: "CI",
      status: "QUEUED",
      canRetry: false,
    });
    expect(appClient.graphql).toHaveBeenCalledWith(
      expect.objectContaining({ installationId: "456" }),
      expect.stringContaining("VerifyGitHubAppRepository"),
      { owner: "acme", name: "widgets" },
      "ACTIONS_PAGE",
    );
    expect(appClient.rerun).toHaveBeenCalledWith(
      expect.objectContaining({ appId: "123" }),
      {
        owner: "acme",
        repository: "widgets",
        workflowRunId: "987",
        requestSource: "ACTIONS_PAGE",
      },
    );
    expect(state.auditEvents).toContainEqual(
      expect.objectContaining({
        operation: "GITHUB_ACTIONS_WORKFLOW_RERUN",
        githubRequestId: "REST-1",
        outcome: "SUCCESS",
      }),
    );
    await expect(
      new GitHubService().retryWorkflowJob(
        "repository-1",
        "check-suite-1",
        "11",
        "ACTIONS_PAGE",
        {
          actor: "control-plane",
          ipAddress: "127.0.0.1",
        },
      ),
    ).resolves.toBe(true);
    expect(appClient.rerunJob).toHaveBeenCalledWith(
      expect.objectContaining({ appId: "123" }),
      {
        owner: "acme",
        repository: "widgets",
        workflowRunId: "987",
        jobId: "11",
        requestSource: "ACTIONS_PAGE",
      },
    );
    expect(state.auditEvents).toContainEqual(
      expect.objectContaining({
        operation: "GITHUB_ACTIONS_JOB_RERUN",
        jobId: "11",
        githubRequestId: "REST-JOB-1",
        outcome: "SUCCESS",
      }),
    );
    appClient.rerunJob.mockRejectedValueOnce(new Error("rerun failed"));
    await expect(
      new GitHubService().retryWorkflowJob(
        "repository-1",
        "check-suite-1",
        "12",
        "ACTIONS_PAGE",
        {
          actor: "control-plane",
          ipAddress: "127.0.0.1",
        },
      ),
    ).rejects.toThrow("rerun failed");
    expect(state.auditEvents).toContainEqual(
      expect.objectContaining({
        operation: "GITHUB_ACTIONS_JOB_RERUN",
        jobId: "12",
        outcome: "FAILURE",
      }),
    );
  });

  test.each([
    [false, "GITHUB_ACTIONS_WORKFLOW_CANCEL"],
    [true, "GITHUB_ACTIONS_WORKFLOW_FORCE_CANCEL"],
  ])(
    "cancels an Actions workflow with force=%s and audits %s",
    async (force, operation) => {
      await expect(
        new GitHubService().cancelActionsWorkflowRun(
          "codebase-repository-1",
          "987",
          force,
          "ACTIONS_PAGE",
          { actor: "control-plane", ipAddress: "127.0.0.1" },
        ),
      ).resolves.toBe(true);

      expect(appClient.cancel).toHaveBeenCalledWith(
        expect.objectContaining({ appId: "123", installationId: "456" }),
        {
          owner: "acme",
          repository: "widgets",
          workflowRunId: "987",
          force,
          requestSource: "ACTIONS_PAGE",
        },
      );
      expect(state.auditEvents).toContainEqual(
        expect.objectContaining({
          operation,
          repositoryId: "codebase-repository-1",
          githubRequestId: "REST-CANCEL-1",
          outcome: "SUCCESS",
        }),
      );
    },
  );

  test("links pull requests to worktrees in the normalized head repository", async () => {
    let headRepository: { nameWithOwner: string } | null = {
      nameWithOwner: "ForkOwner/MixedRepo",
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as {
          query: string;
          variables: Record<string, unknown>;
        };
        if (!body.query.includes("query GitHubPullRequestDetail")) {
          throw new Error(`Unexpected query: ${body.query}`);
        }
        return response({
          data: {
            repository: {
              pullRequest: {
                ...rawPullRequest("pull-request-1", "APP-42 Add API"),
                headRepository,
                body: "",
                bodyHTML: "",
                author: null,
                assignees: {
                  nodes: [],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
                reviewThreads: {
                  nodes: [rawReviewThread("detail-thread", { headRepository })],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
                baseRefName: "main",
                state: "OPEN",
                isDraft: false,
                mergeable: "MERGEABLE",
                additions: 1,
                deletions: 0,
                changedFiles: 1,
                commits: { totalCount: 1 },
                mergedAt: null,
              },
            },
          },
        });
      }),
    );
    state.linkedCodebaseRepository = {
      id: "fork-repository",
      canonicalOrigin: "github.com/forkowner/mixedrepo",
    };
    state.linkedWorktree = {
      id: "fork-worktree",
      branch: "feature/app-42",
      highlightColor: "violet",
    };
    const service = new GitHubService();

    const publish = vi.spyOn(agentEventBus, "publish");
    await expect(
      service.pullRequest("acme", "widgets", 17),
    ).resolves.toMatchObject({
      worktreeId: "fork-worktree",
      worktreeHighlightColor: "violet",
      reviewThreads: [
        {
          pullRequest: {
            worktreeId: "fork-worktree",
            worktreeHighlightColor: "violet",
          },
        },
      ],
    });
    expect(publish).toHaveBeenCalledWith(
      GITHUB_PULL_REQUEST_OBSERVED_TOPIC,
      expect.objectContaining({ id: "pull-request-1" }),
    );
    expect(state.codebaseRepositoryOrigins).toEqual([
      "github.com/acme/widgets",
      "github.com/forkowner/mixedrepo",
    ]);

    state.codebaseRepositoryOrigins = [];
    headRepository = null;
    await expect(
      service.pullRequest("acme", "widgets", 17),
    ).resolves.toMatchObject({
      worktreeId: null,
      worktreeHighlightColor: null,
      reviewThreads: [
        {
          pullRequest: {
            worktreeId: null,
            worktreeHighlightColor: null,
          },
        },
      ],
    });
    expect(state.codebaseRepositoryOrigins).toEqual([
      "github.com/acme/widgets",
    ]);
  });

  test("keeps the App private key write-only and verifies before replacing settings", async () => {
    const service = new GitHubService();
    await expect(
      service.saveAppSettings(
        { appId: "123", installationId: "789", privateKey: null },
        { actor: "control-plane", ipAddress: null },
      ),
    ).resolves.toMatchObject({
      configured: true,
      appId: "123",
      installationId: "789",
      privateKeyConfigured: true,
      keyFingerprint: "SHA256:new-fingerprint",
    });
    expect(appClient.verify).toHaveBeenCalledWith(
      expect.objectContaining({
        privateKey: "stored-private-key",
        installationId: "789",
      }),
    );
    expect(await service.getAppSettings()).not.toHaveProperty("privateKey");
    expect(cacheClient.clearForCredentialChange).toHaveBeenCalledWith("APP");

    await expect(
      service.saveAppSettings(
        { appId: "999", installationId: "789", privateKey: null },
        { actor: "control-plane", ipAddress: null },
      ),
    ).rejects.toThrow("replacement private key");
    expect(state.appSettings?.appId).toBe("123");
  });

  test("clears PAT cache state only when credentials change in settings", async () => {
    const service = new GitHubService();

    await expect(
      service.saveSettings({ apiToken: "replacement-token" }),
    ).resolves.toMatchObject({ tokenConfigured: true });
    expect(state.apiToken).toBe("replacement-token");
    expect(cacheClient.clearForCredentialChange).toHaveBeenCalledWith("PAT");

    cacheClient.clearForCredentialChange.mockClear();
    await expect(
      service.saveSettings({ actionsNotificationPollIntervalSeconds: 120 }),
    ).resolves.toMatchObject({ tokenConfigured: true });
    expect(cacheClient.clearForCredentialChange).not.toHaveBeenCalled();
  });

  test("enables enhanced pipeline webhooks only after permissions and events verify", async () => {
    const service = new GitHubService();

    await expect(
      service.saveAppSettings(
        {
          appId: "123",
          installationId: "456",
          privateKey: null,
          enhancedPipelineWebhooksEnabled: true,
        },
        { actor: "control-plane", ipAddress: null },
        "https://control.example",
      ),
    ).resolves.toMatchObject({
      enhancedPipelineWebhooksEnabled: true,
      enhancedPipelineWebhooksReady: true,
      enhancedPipelineWebhooksMissing: [],
    });
    expect(state.appSettings?.enhancedPipelineWebhooksEnabled).toBe(true);
  });

  test("reports precise enhanced webhook remediation before changing the webhook", async () => {
    appClient.verify.mockResolvedValueOnce({
      appId: "123",
      installationId: "456",
      keyFingerprint: "SHA256:new-fingerprint",
      appSlug: "workflow-rerunner",
      appOwnerLogin: "bludesign",
      appOwnerType: "Organization",
      accountLogin: "acme",
      repositorySelection: "selected",
      actionsPermission: "read",
      checksPermission: "none",
      commitStatusesPermission: "none",
      webhookEvents: ["workflow_run"],
      viewerLogin: "workflow-rerunner[bot]",
      verifiedAt: new Date("2026-07-16T00:00:00.000Z"),
    });

    await expect(
      new GitHubService().saveAppSettings(
        {
          appId: "123",
          installationId: "456",
          privateKey: null,
          enhancedPipelineWebhooksEnabled: true,
        },
        { actor: "control-plane", ipAddress: null },
        "https://control.example",
      ),
    ).rejects.toThrow(
      /Checks read permission.*Commit statuses read permission.*workflow_job/,
    );
    expect(appClient.configureWebhook).not.toHaveBeenCalled();
    expect(state.appSettings?.enhancedPipelineWebhooksEnabled).toBe(false);
  });

  test("configures and preserves a signed webhook only for a public HTTPS origin", async () => {
    const service = new GitHubService();

    await expect(
      service.saveAppSettings(
        { appId: "123", installationId: "456", privateKey: null },
        { actor: "control-plane", ipAddress: null },
        "https://control.example",
      ),
    ).resolves.toMatchObject({
      webhookConfigured: true,
      webhookUrl: "https://control.example/api/public/github/webhook",
    });
    expect(appClient.configureWebhook).toHaveBeenCalledWith(
      expect.objectContaining({ appId: "123", installationId: "456" }),
      {
        url: "https://control.example/api/public/github/webhook",
        secret: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      },
    );
    const secret = state.webhookSecret;

    await expect(
      service.saveAppSettings(
        { appId: "123", installationId: "456", privateKey: null },
        { actor: "control-plane", ipAddress: null },
        "https://other.example",
      ),
    ).resolves.toMatchObject({
      webhookConfigured: true,
      webhookUrl: "https://control.example/api/public/github/webhook",
    });
    expect(state.webhookSecret).toBe(secret);
    expect(appClient.configureWebhook).toHaveBeenCalledTimes(1);
  });

  test("uses an explicit public webhook URL instead of the request origin", async () => {
    const service = new GitHubService();

    await expect(
      service.saveAppSettings(
        {
          appId: "123",
          installationId: "456",
          privateKey: null,
          webhookUrl: "https://hooks.example/github-actions",
        },
        { actor: "control-plane", ipAddress: null },
        "https://control.example",
      ),
    ).resolves.toMatchObject({
      webhookConfigured: true,
      webhookUrl: "https://hooks.example/github-actions",
    });
    expect(appClient.configureWebhook).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        url: "https://hooks.example/github-actions",
      }),
    );
  });

  test("rejects a read-only webhook change before reconfiguring GitHub", async () => {
    state.credentialStoreReadOnly = true;

    await expect(
      new GitHubService().saveAppSettings(
        {
          appId: "123",
          installationId: "456",
          privateKey: null,
          webhookUrl: "https://hooks.example/github-actions",
        },
        { actor: "control-plane", ipAddress: null },
      ),
    ).rejects.toMatchObject({ code: "CREDENTIAL_STORE_READ_ONLY" });
    expect(state.credentialWritabilityChecks).toBe(1);
    expect(appClient.configureWebhook).not.toHaveBeenCalled();
    expect(state.appSettings?.webhookUrl ?? null).toBeNull();
    expect(state.webhookSecret).toBeNull();
  });

  test("saves verified App settings when GitHub reports that webhooks are disabled", async () => {
    appClient.configureWebhook.mockResolvedValue({
      configured: false,
      githubRequestId: "HOOK-404",
    });
    const service = new GitHubService();

    await expect(
      service.saveAppSettings(
        {
          appId: "123",
          installationId: "456",
          privateKey: null,
          webhookUrl: "https://control.example/api/public/github/webhook",
        },
        { actor: "control-plane", ipAddress: null },
      ),
    ).resolves.toMatchObject({
      configured: true,
      webhookConfigured: false,
      webhookUrl: "https://control.example/api/public/github/webhook",
      webhookConfiguredAt: null,
    });
    expect(state.webhookSecret).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  test.each([
    "http://hooks.example/github",
    "https://127.0.0.1/github",
    "https://hooks.example/github?token=secret",
  ])("rejects unsafe explicit webhook URL %s", async (webhookUrl) => {
    const service = new GitHubService();

    await expect(
      service.saveAppSettings(
        {
          appId: "123",
          installationId: "456",
          privateKey: null,
          webhookUrl,
        },
        { actor: "control-plane", ipAddress: null },
      ),
    ).rejects.toThrow("Webhook URL must be a public HTTPS URL");
    expect(appClient.verify).not.toHaveBeenCalled();
    expect(appClient.configureWebhook).not.toHaveBeenCalled();
  });

  test.each([
    "http://control.example",
    "https://127.0.0.1:3000",
    "https://[fd00::1]",
  ])(
    "leaves webhook setup unavailable for non-public origin %s",
    async (origin) => {
      const service = new GitHubService();

      await expect(
        service.saveAppSettings(
          { appId: "123", installationId: "456", privateKey: null },
          { actor: "control-plane", ipAddress: null },
          origin,
        ),
      ).resolves.toMatchObject({ webhookConfigured: false, webhookUrl: null });
      expect(appClient.configureWebhook).not.toHaveBeenCalled();
      expect(state.webhookSecret).toBeNull();
    },
  );

  test("rejects suites outside the managed repository before using App credentials", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        response({
          data: {
            node: {
              id: "check-suite-1",
              status: "COMPLETED",
              conclusion: "FAILURE",
              url: "https://github.com/checks/1",
              app: { name: "GitHub Actions", slug: "github-actions" },
              repository: {
                id: "different-repository",
                name: "widgets",
                owner: { login: "acme" },
              },
              workflowRun: {
                databaseId: "987",
                url: "https://github.com/actions/runs/987",
                runNumber: 1,
                workflow: { name: "CI" },
              },
            },
          },
        }),
      ),
    );

    await expect(
      new GitHubService().retryPipeline(
        "repository-1",
        "check-suite-1",
        "ACTIONS_PAGE",
        {
          actor: "control-plane",
          ipAddress: null,
        },
      ),
    ).rejects.toThrow("does not belong");
    expect(appClient.rerun).not.toHaveBeenCalled();
    expect(state.auditEvents).toContainEqual(
      expect.objectContaining({
        errorCode: "CHECK_SUITE_REPOSITORY_MISMATCH",
        outcome: "FAILURE",
      }),
    );
  });

  test.each([
    ["NOT_GITHUB_ACTIONS", { app: { name: "CircleCI", slug: "circleci" } }],
    ["WORKFLOW_NOT_COMPLETED", { status: "IN_PROGRESS" }],
    ["WORKFLOW_RUN_UNAVAILABLE", { workflowRun: null }],
  ])("rejects an unsafe workflow with %s", async (errorCode, override) => {
    const checkSuite = {
      id: "check-suite-1",
      status: "COMPLETED",
      conclusion: "FAILURE",
      url: "https://github.com/acme/widgets/checks/1",
      app: { name: "GitHub Actions", slug: "github-actions" },
      repository: {
        id: "repository-1",
        name: "widgets",
        owner: { login: "acme" },
      },
      workflowRun: {
        databaseId: "987",
        url: "https://github.com/acme/widgets/actions/runs/987",
        runNumber: 1,
        workflow: { name: "CI" },
      },
      ...override,
    };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(response({ data: { node: checkSuite } })),
    );

    await expect(
      new GitHubService().retryPipeline(
        "repository-1",
        "check-suite-1",
        "ACTIONS_PAGE",
        {
          actor: "control-plane",
          ipAddress: null,
        },
      ),
    ).rejects.toMatchObject({ code: errorCode });
    expect(appClient.rerun).not.toHaveBeenCalled();
    expect(state.auditEvents).toContainEqual(
      expect.objectContaining({ errorCode, outcome: "FAILURE" }),
    );
  });

  test("rejects repositories that are not installed for the configured App", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        response({
          data: {
            node: {
              id: "check-suite-1",
              status: "COMPLETED",
              conclusion: "FAILURE",
              url: "https://github.com/acme/widgets/checks/1",
              app: { name: "GitHub Actions", slug: "github-actions" },
              repository: {
                id: "repository-1",
                name: "widgets",
                owner: { login: "acme" },
              },
              workflowRun: {
                databaseId: "987",
                url: "https://github.com/acme/widgets/actions/runs/987",
                runNumber: 1,
                workflow: { name: "CI" },
              },
            },
          },
        }),
      ),
    );
    appClient.graphql.mockResolvedValue({
      data: { repository: null },
      githubRequestId: "GRAPHQL-404",
    });

    await expect(
      new GitHubService().retryPipeline(
        "repository-1",
        "check-suite-1",
        "ACTIONS_PAGE",
        {
          actor: "control-plane",
          ipAddress: null,
        },
      ),
    ).rejects.toMatchObject({ code: "REPOSITORY_NOT_INSTALLED" });
    expect(appClient.rerun).not.toHaveBeenCalled();
  });

  test("requires a verified GitHub App before rerunning", async () => {
    state.appSettings = null;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        response({
          data: {
            node: {
              id: "check-suite-1",
              status: "COMPLETED",
              conclusion: "FAILURE",
              url: "https://github.com/acme/widgets/checks/1",
              app: { name: "GitHub Actions", slug: "github-actions" },
              repository: {
                id: "repository-1",
                name: "widgets",
                owner: { login: "acme" },
              },
              workflowRun: {
                databaseId: "987",
                url: "https://github.com/acme/widgets/actions/runs/987",
                runNumber: 1,
                workflow: { name: "CI" },
              },
            },
          },
        }),
      ),
    );

    await expect(
      new GitHubService().retryPipeline(
        "repository-1",
        "check-suite-1",
        "ACTIONS_PAGE",
        {
          actor: "control-plane",
          ipAddress: null,
        },
      ),
    ).rejects.toMatchObject({ code: "GITHUB_APP_NOT_CONFIGURED" });
    expect(appClient.rerun).not.toHaveBeenCalled();
  });

  test("loads enabled merge methods and merges with verified commit details", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/user/emails")) {
        return response([
          { email: "octocat@example.com", verified: true, primary: true },
          {
            email: "unverified@example.com",
            verified: false,
            primary: false,
          },
        ]);
      }
      const body = JSON.parse(String(init?.body)) as {
        query: string;
        variables: Record<string, unknown>;
      };
      if (body.query.includes("query GitHubPullRequestMergeOptions")) {
        return response({
          data: {
            viewer: { email: "octocat@example.com" },
            repository: {
              mergeCommitAllowed: true,
              rebaseMergeAllowed: false,
              squashMergeAllowed: true,
              viewerPermission: "WRITE",
              pullRequest: {
                id: "pull-request-1",
                title: "APP-42 Add API",
                body: "Detailed description",
                url: "https://github.com/acme/widgets/pull/17",
                state: "OPEN",
                isDraft: false,
                mergeable: "MERGEABLE",
                mergeStateStatus: "CLEAN",
                headRefOid: "head-oid-1",
                headRefName: "feature",
                headRepository: { nameWithOwner: "acme/widgets" },
                mergedAt: null,
                autoMergeRequest: null,
                viewerCanEnableAutoMerge: false,
                viewerCanDisableAutoMerge: false,
              },
            },
          },
        });
      }
      if (body.query.includes("mutation MergeGitHubPullRequest")) {
        expect(body.variables).toEqual({
          pullRequestId: "pull-request-1",
          method: "SQUASH",
          commitHeadline: "APP-42 Ship API",
          commitBody: "Release notes",
          authorEmail: "octocat@example.com",
          expectedHeadOid: "head-oid-1",
        });
        return response({
          data: {
            mergePullRequest: {
              pullRequest: {
                id: "pull-request-1",
                state: "MERGED",
                url: "https://github.com/acme/widgets/pull/17",
                mergedAt: "2026-07-17T00:00:00.000Z",
              },
            },
          },
        });
      }
      throw new Error(`Unexpected query: ${body.query}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const service = new GitHubService();

    await expect(
      service.pullRequestMergeOptions("acme", "widgets", 17),
    ).resolves.toMatchObject({
      defaultMethod: "SQUASH",
      defaultDeleteWorktree: false,
      defaultMoveTicketToDone: false,
      availableMethods: ["SQUASH", "MERGE"],
      commitEmails: ["octocat@example.com"],
      defaultCommitEmail: "octocat@example.com",
      defaultCommitHeadline: "APP-42 Add API (#17)",
      defaultCommitBody: "Detailed description",
      canMerge: true,
      canEnableAutoMerge: false,
      autoMergeEnabled: false,
      viewerCanDisableAutoMerge: false,
      mergeStateStatus: "CLEAN",
      headRefOid: "head-oid-1",
      blockedReason: null,
    });
    state.mergePreferences = {
      defaultMergeMethod: "MERGE",
      emptyMergeCommitDescription: true,
    };
    await expect(
      service.pullRequestMergeOptions("acme", "widgets", 17),
    ).resolves.toMatchObject({ defaultMethod: "MERGE", defaultCommitBody: "" });
    state.mergePreferences = {
      defaultMergeMethod: "REBASE",
      emptyMergeCommitDescription: false,
    };
    await expect(
      service.pullRequestMergeOptions("acme", "widgets", 17),
    ).resolves.toMatchObject({
      defaultMethod: "SQUASH",
      defaultCommitBody: "Detailed description",
    });
    await expect(
      service.mergePullRequest({
        owner: "acme",
        name: "widgets",
        number: 17,
        method: "SQUASH",
        commitHeadline: "APP-42 Ship API",
        commitBody: "Release notes",
        authorEmail: "octocat@example.com",
      }),
    ).resolves.toMatchObject({ state: "MERGED" });
  });

  test.each(["blocked", "unavailable", "new head"])(
    "rechecks merge status live after the dialog is cached: %s",
    async (change) => {
      let dialogLoaded = false;
      let cachedStatus: unknown;
      const normalQuery = cacheClient.query.getMockImplementation()!;
      cacheClient.query.mockImplementation(async (input) => {
        if (input.operation === "GitHubPullRequestMergeOptions") {
          if (cachedStatus && !input.force)
            return { data: cachedStatus, fetchedAt: new Date() };
          try {
            const result = await normalQuery(input);
            cachedStatus = result.data;
            return result;
          } catch (error) {
            if (cachedStatus && input.allowStaleOnError !== false)
              return { data: cachedStatus, fetchedAt: new Date() };
            throw error;
          }
        }
        return normalQuery(input);
      });
      const mergeWrite = vi.fn();
      const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes("/actions/runs"))
          return response({ total_count: 0, workflow_runs: [] });
        if (url.includes("/user/emails")) return response([]);
        const body = JSON.parse(String(init?.body));
        if (body.query.includes("query GitHubPullRequestMergeOptions")) {
          if (dialogLoaded && change === "unavailable")
            return response({ message: "GitHub unavailable" }, 503);
          return response({
            data: {
              viewer: { email: "" },
              repository: {
                mergeCommitAllowed: true,
                squashMergeAllowed: true,
                rebaseMergeAllowed: true,
                viewerPermission: "WRITE",
                pullRequest: {
                  id: "pull-request-1",
                  title: "Ship feature",
                  body: "",
                  url: "https://github.com/acme/widgets/pull/17",
                  state: "OPEN",
                  isDraft: false,
                  mergeable: "MERGEABLE",
                  mergeStateStatus:
                    dialogLoaded && change === "blocked" ? "BLOCKED" : "CLEAN",
                  headRefOid: dialogLoaded ? "new-head" : "dialog-head",
                  headRefName: "feature",
                  headRepository: { nameWithOwner: "acme/widgets" },
                  mergedAt: null,
                },
              },
            },
          });
        }
        if (body.query.includes("mutation MergeGitHubPullRequest")) {
          mergeWrite(body.variables);
          return response({
            data: {
              mergePullRequest: {
                pullRequest: {
                  id: "pull-request-1",
                  state: "MERGED",
                  url: "https://github.com/acme/widgets/pull/17",
                  mergedAt: new Date().toISOString(),
                },
              },
            },
          });
        }
        throw new Error("Unexpected request");
      });
      vi.stubGlobal("fetch", fetchMock);
      const service = new GitHubService();
      await service.activeActionsCount();
      await expect(
        service.pullRequestMergeOptions("acme", "widgets", 17),
      ).resolves.toMatchObject({ canMerge: true, headRefOid: "dialog-head" });
      dialogLoaded = true;
      // An exhausted REST bucket must not turn a GraphQL merge check into a cache hit.
      state.restRateLimit = {
        limit: 5000,
        used: 5000,
        remaining: 0,
        resource: "core",
        resetAt: new Date(Date.now() + 60_000),
      };
      const result = service.mergePullRequest({
        owner: "acme",
        name: "widgets",
        number: 17,
        method: "SQUASH",
        commitHeadline: "Ship feature",
        commitBody: "",
      });
      if (change === "new head") {
        await expect(result).resolves.toMatchObject({ state: "MERGED" });
        expect(mergeWrite).toHaveBeenCalledWith(
          expect.objectContaining({ expectedHeadOid: "new-head" }),
        );
      } else {
        await expect(result).rejects.toThrow(
          change === "blocked"
            ? "Required reviews"
            : "GitHub returned HTTP 503",
        );
        expect(mergeWrite).not.toHaveBeenCalled();
      }
      expect(cacheClient.query).toHaveBeenLastCalledWith(
        expect.objectContaining({
          operation: "GitHubPullRequestMergeOptions",
          force: true,
          allowStaleOnError: false,
        }),
      );
    },
  );

  test.each([
    ["FAILURE", "SUCCESS", "APPROVED", "pipeline failed"],
    ["SUCCESS", "PENDING", "APPROVED", "Wait for checks"],
    ["SUCCESS", "SUCCESS", "CHANGES_REQUESTED", "approval status"],
    ["SUCCESS", "SUCCESS", undefined, "approval status"],
    [null, null, null, null],
    ["SUCCESS", "SUCCESS", "APPROVED", null],
  ] as const)(
    "rechecks Action Center rollup %s, check %s and approval %s before submitting",
    async (rollup, check, approval, blocker) => {
      const pr = {
        id: "pr-17",
        state: "OPEN",
        isDraft: false,
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        headRefOid: "reviewed-head",
        headRefName: "feature",
        headRepository: { nameWithOwner: "acme/widgets" },
        baseRefName: "main",
      };
      const responseFor = (pullRequest: typeof pr) => ({
        data: {
          viewer: { email: "" },
          repository: {
            squashMergeAllowed: true,
            viewerPermission: "WRITE",
            pullRequest,
          },
        },
        fetchedAt: new Date(),
      });
      const fresh = {
        ...pr,
        reviewDecision: approval,
        statusCheckRollup: rollup && {
          state: rollup,
          contexts: {
            nodes: [{ __typename: "StatusContext", state: check }],
            pageInfo: { hasNextPage: false },
          },
        },
      };
      cacheClient.query
        .mockResolvedValueOnce(responseFor(pr))
        .mockResolvedValueOnce(responseFor(fresh));
      const submit = vi.fn(async () =>
        response({
          data: {
            mergePullRequest: { pullRequest: { ...pr, state: "MERGED" } },
          },
        }),
      );
      vi.stubGlobal("fetch", submit);
      const merge = new GitHubService().mergePullRequest({
        owner: "acme",
        name: "widgets",
        number: 17,
        method: "SQUASH",
        commitHeadline: "Ship feature",
        commitBody: "",
        reviewedMerge: {
          itemId: "batch-item",
          requireActionCenterReadiness: true,
          headSha: pr.headRefOid,
          sourceBranch: pr.headRefName,
          sourceOrigin: "github.com/acme/widgets",
          targetBranch: pr.baseRefName,
        },
      });
      if (blocker) {
        await expect(merge).rejects.toThrow(blocker);
        expect(submit).not.toHaveBeenCalled();
      } else {
        await expect(merge).resolves.toMatchObject({ state: "MERGED" });
        expect(submit).toHaveBeenCalledOnce();
      }
      expect(cacheClient.query).toHaveBeenLastCalledWith(
        expect.objectContaining({
          query: expect.stringMatching(/reviewDecision\s+statusCheckRollup/),
          force: true,
          allowStaleOnError: false,
        }),
      );
    },
  );

  test.each([
    "same request",
    "new source",
    "new target",
    "conflict after submit",
    "missing response",
    "unconfirmed response",
    "primary rate limit",
    "secondary rate limit",
    "partial response",
  ])(
    "checks the reviewed Bulk Merge revision again after acquiring the reservation (%s)",
    async (change) => {
      let reads = 0;
      const submit = vi.fn();
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body));
          if (body.query.includes("query GitHubPullRequestMergeOptions")) {
            const changed = ++reads > 1;
            const observed = reads > 2;
            return response({
              data: {
                viewer: { email: "" },
                repository: {
                  squashMergeAllowed: true,
                  viewerPermission: "WRITE",
                  pullRequest: {
                    id: "pr-17",
                    state:
                      observed && change === "missing response"
                        ? "MERGED"
                        : "OPEN",
                    isDraft: false,
                    mergeable: "MERGEABLE",
                    mergeStateStatus: "CLEAN",
                    headRefOid:
                      (changed && change === "new source") ||
                      (observed && change === "conflict after submit")
                        ? "new-head"
                        : "reviewed-head",
                    headRefName: "feature",
                    headRepository: { nameWithOwner: "acme/widgets" },
                    baseRefName:
                      changed && change === "new target" ? "release" : "main",
                  },
                },
              },
            });
          }
          if (body.query.includes("mutation MergeGitHubPullRequest")) {
            submit(body.variables);
            if (
              change === "missing response" ||
              change === "unconfirmed response"
            )
              return new Response("invalid JSON");
            if (change === "primary rate limit")
              return response({
                data: null,
                errors: [
                  { type: "RATE_LIMITED", message: "Wait before retrying" },
                ],
              });
            if (
              change === "secondary rate limit" ||
              change === "partial response"
            )
              return response({
                errors: [
                  { message: "You have exceeded a secondary rate limit." },
                ],
                ...(change === "partial response"
                  ? { data: { mergePullRequest: { pullRequest: null } } }
                  : {}),
              });
            if (change === "conflict after submit")
              return new Response(
                JSON.stringify({ errors: [{ message: "Head changed" }] }),
                { status: 409 },
              );
            return response({
              data: {
                mergePullRequest: {
                  pullRequest: {
                    id: "pr-17",
                    state: "MERGED",
                    headRefOid: "reviewed-head",
                    baseRefName: "main",
                  },
                },
              },
            });
          }
          throw new Error(`Unexpected GitHub request: ${body.query}`);
        }),
      );

      const merge = new GitHubService().mergePullRequest({
        owner: "acme",
        name: "widgets",
        number: 17,
        method: "SQUASH",
        commitHeadline: "Ship feature",
        commitBody: "",
        reviewedMerge: {
          itemId: "batch-item",
          headSha: "reviewed-head",
          sourceBranch: "feature",
          sourceOrigin: "github.com/acme/widgets",
          targetBranch: "main",
        },
      });
      if (change === "same request" || change === "missing response") {
        await expect(merge).resolves.toMatchObject({ state: "MERGED" });
        expect(submit).toHaveBeenCalledOnce();
        expect(submit).toHaveBeenCalledWith(
          expect.objectContaining({ expectedHeadOid: "reviewed-head" }),
        );
      } else if (
        change === "primary rate limit" ||
        change === "secondary rate limit"
      ) {
        await expect(merge).rejects.not.toHaveProperty("mergeOutcomeUnknown");
        expect(submit).toHaveBeenCalledOnce();
        expect(reads).toBe(2);
      } else if (
        change === "unconfirmed response" ||
        change === "partial response"
      ) {
        await expect(merge).rejects.toHaveProperty("mergeOutcomeUnknown", true);
        expect(submit).toHaveBeenCalledOnce();
      } else if (change === "conflict after submit") {
        await expect(merge).rejects.toThrow(
          "The reviewed source or target changed",
        );
        expect(submit).toHaveBeenCalledOnce();
      } else {
        await expect(merge).rejects.toThrow(
          "The reviewed pull request changed",
        );
        expect(submit).not.toHaveBeenCalled();
      }
    },
  );

  test("reports unmet GitHub merge requirements before mutation", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes("/user/emails")) return response([]);
        const body = JSON.parse(String(init?.body)) as {
          query: string;
          variables: Record<string, unknown>;
        };
        if (body.query.includes("query GitHubPullRequestMergeOptions")) {
          return response({
            data: {
              viewer: { email: "" },
              repository: {
                mergeCommitAllowed: true,
                rebaseMergeAllowed: true,
                squashMergeAllowed: true,
                viewerPermission: "WRITE",
                pullRequest: {
                  id: "pull-request-1",
                  title: "APP-42 Add API",
                  body: "",
                  url: "https://github.com/acme/widgets/pull/17",
                  state: "OPEN",
                  isDraft: false,
                  mergeable: "MERGEABLE",
                  mergeStateStatus: "BLOCKED",
                  headRefOid: "head-oid-1",
                },
              },
            },
          });
        }
        throw new Error(`Unexpected query: ${body.query}`);
      }),
    );
    const service = new GitHubService();

    await expect(
      service.pullRequestMergeOptions("acme", "widgets", 17),
    ).resolves.toMatchObject({
      canMerge: false,
      blockedReason: expect.stringContaining("Required reviews"),
    });
    await expect(
      service.mergePullRequest({
        owner: "acme",
        name: "widgets",
        number: 17,
        method: "SQUASH",
        commitHeadline: "APP-42 Add API",
        commitBody: "",
      }),
    ).rejects.toThrow("Required reviews");
  });

  test("enables GitHub-native auto merge for a blocked pull request", async () => {
    let enabled = false;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        query: string;
        variables: Record<string, unknown>;
      };
      const pullRequest = {
        id: "pull-request-auto-merge",
        title: "APP-84 Add automation",
        body: "Wait for required checks",
        url: "https://github.com/acme/widgets/pull/84",
        state: "OPEN",
        isDraft: false,
        mergeable: "MERGEABLE",
        mergeStateStatus: "BLOCKED",
        headRefOid: "head-oid-84",
        headRefName: "feature/APP-84",
        headRepository: { nameWithOwner: "acme/widgets" },
        mergedAt: null,
        autoMergeRequest: enabled
          ? { enabledAt: "2026-07-25T00:00:00Z" }
          : null,
        viewerCanEnableAutoMerge: !enabled,
        viewerCanDisableAutoMerge: enabled,
      };
      if (body.query.includes("query GitHubPullRequestMergeOptions")) {
        return response({
          data: {
            viewer: { email: "" },
            repository: {
              mergeCommitAllowed: true,
              rebaseMergeAllowed: true,
              squashMergeAllowed: true,
              viewerPermission: "WRITE",
              pullRequest,
            },
          },
        });
      }
      if (body.query.includes("mutation EnableGitHubPullRequestAutoMerge")) {
        expect(body.variables).toEqual({
          pullRequestId: "pull-request-auto-merge",
          method: "SQUASH",
          commitHeadline: "APP-84 Add automation",
          commitBody: "Wait for required checks",
          authorEmail: null,
        });
        enabled = true;
        return response({
          data: {
            enablePullRequestAutoMerge: {
              pullRequest: {
                ...pullRequest,
                autoMergeRequest: {
                  enabledAt: "2026-07-25T00:00:00Z",
                },
                viewerCanEnableAutoMerge: false,
                viewerCanDisableAutoMerge: true,
              },
            },
          },
        });
      }
      throw new Error(`Unexpected query: ${body.query}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      new GitHubService().enablePullRequestAutoMerge({
        owner: "acme",
        name: "widgets",
        number: 84,
        method: "SQUASH",
        commitHeadline: "APP-84 Add automation",
        commitBody: "Wait for required checks",
      }),
    ).resolves.toMatchObject({
      state: "OPEN",
      autoMergeEnabled: true,
      headRefName: "feature/APP-84",
      headRepositoryNameWithOwner: "acme/widgets",
      mergeStateStatus: "BLOCKED",
    });
  });

  test("blocks merge options and mutations for viewers without write access", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/user/emails")) return response([]);
      const body = JSON.parse(String(init?.body)) as { query: string };
      if (body.query.includes("query GitHubPullRequestMergeOptions")) {
        return response({
          data: {
            viewer: { email: "" },
            repository: {
              mergeCommitAllowed: true,
              rebaseMergeAllowed: true,
              squashMergeAllowed: true,
              viewerPermission: "READ",
              pullRequest: {
                id: "pull-request-1",
                title: "APP-42 Add API",
                body: "",
                url: "https://github.com/acme/widgets/pull/17",
                state: "OPEN",
                isDraft: false,
                mergeable: "MERGEABLE",
                mergeStateStatus: "CLEAN",
                headRefOid: "head-oid-1",
              },
            },
          },
        });
      }
      throw new Error(`Unexpected query: ${body.query}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const service = new GitHubService();

    await expect(
      service.pullRequestMergeOptions("acme", "widgets", 17),
    ).resolves.toMatchObject({
      canMerge: false,
      blockedReason: expect.stringContaining("permission"),
    });
    await expect(
      service.mergePullRequest({
        owner: "acme",
        name: "widgets",
        number: 17,
        method: "SQUASH",
        commitHeadline: "APP-42 Add API",
        commitBody: "",
      }),
    ).rejects.toThrow("permission");
    expect(
      fetchMock.mock.calls.some(([, init]) =>
        String(init?.body).includes("mutation MergeGitHubPullRequest"),
      ),
    ).toBe(false);
  });

  test("selects the verified primary email instead of the first sorted email", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes("/user/emails")) {
          return response([
            { email: "z-primary@example.com", verified: true, primary: true },
            {
              email: "a-secondary@example.com",
              verified: true,
              primary: false,
            },
          ]);
        }
        const body = JSON.parse(String(init?.body)) as { query: string };
        if (body.query.includes("query GitHubPullRequestMergeOptions")) {
          return response({
            data: {
              viewer: { email: "" },
              repository: {
                mergeCommitAllowed: false,
                rebaseMergeAllowed: false,
                squashMergeAllowed: true,
                viewerPermission: "WRITE",
                pullRequest: {
                  id: "pull-request-1",
                  title: "APP-42 Add API",
                  body: "",
                  url: "https://github.com/acme/widgets/pull/17",
                  state: "OPEN",
                  isDraft: false,
                  mergeable: "MERGEABLE",
                  mergeStateStatus: "CLEAN",
                  headRefOid: "head-oid-1",
                },
              },
            },
          });
        }
        throw new Error(`Unexpected query: ${body.query}`);
      }),
    );

    await expect(
      new GitHubService().pullRequestMergeOptions("acme", "widgets", 17),
    ).resolves.toMatchObject({
      commitEmails: ["a-secondary@example.com", "z-primary@example.com"],
      defaultCommitEmail: "z-primary@example.com",
    });
  });

  test("preserves verified settings when replacement verification fails", async () => {
    const previous = state.appSettings;
    appClient.verify.mockRejectedValue(new Error("GitHub unavailable"));

    await expect(
      new GitHubService().saveAppSettings(
        {
          appId: "123",
          installationId: "999",
          privateKey: "replacement-private-key",
        },
        { actor: "control-plane", ipAddress: null },
      ),
    ).rejects.toThrow("GitHub unavailable");
    expect(state.appSettings).toEqual(previous);
    expect(state.auditEvents).toContainEqual(
      expect.objectContaining({
        operation: "GITHUB_APP_SETTINGS_SAVE",
        outcome: "FAILURE",
      }),
    );
  });

  test("tints pull request rows with the worktree on their head branch", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as {
          query: string;
          variables: Record<string, unknown>;
        };
        if (body.query.includes("query GitHubViewer")) {
          return response({
            data: {
              viewer: {
                login: "octocat",
                name: "Octo Cat",
                avatarUrl: "https://avatars.example/octocat",
                url: "https://github.com/octocat",
              },
            },
          });
        }
        if (body.query.includes("GitHubPullRequestSearch")) {
          return response({
            data: aliasedSearchData(body.variables, () => ({
              nodes: [rawPullRequest("pull-request-1", "APP-42 Add API")],
              pageInfo: { hasNextPage: false, endCursor: null },
            })),
          });
        }
        throw new Error(`Unexpected query: ${body.query}`);
      }),
    );
    state.worktrees = [
      {
        id: "worktree-1",
        branch: "feature/app-42",
        highlightColor: "violet",
        updatedAt: new Date("2026-07-16T00:00:00.000Z"),
        codebase: { repositoryId: "codebase-repository-1" },
      },
    ];

    const page = await new GitHubService().pullRequests("MINE", null, {
      first: 1,
    });

    expect(page.items[0]).toMatchObject({
      sourceOrigin: "github.com/acme/widgets",
      worktreeId: "worktree-1",
      worktreeHighlightColor: "violet",
    });
  });

  test("does not match pull request rows when GitHub omits the head repository", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as {
          query: string;
          variables: Record<string, unknown>;
        };
        if (body.query.includes("query GitHubViewer")) {
          return response({
            data: {
              viewer: {
                login: "octocat",
                name: "Octo Cat",
                avatarUrl: "https://avatars.example/octocat",
                url: "https://github.com/octocat",
              },
            },
          });
        }
        if (body.query.includes("GitHubPullRequestSearch")) {
          return response({
            data: aliasedSearchData(body.variables, () => ({
              nodes: [
                {
                  ...rawPullRequest("pull-request-1", "APP-42 Add API"),
                  headRepository: null,
                },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            })),
          });
        }
        throw new Error(`Unexpected query: ${body.query}`);
      }),
    );
    state.worktrees = [
      {
        id: "base-worktree",
        branch: "feature/app-42",
        highlightColor: "violet",
        updatedAt: new Date("2026-07-16T00:00:00.000Z"),
        codebase: { repositoryId: "codebase-repository-1" },
      },
    ];

    const page = await new GitHubService().pullRequests("MINE", null, {
      first: 1,
    });

    expect(page.items[0]).toMatchObject({
      sourceOrigin: null,
      worktreeId: null,
      worktreeHighlightColor: null,
    });
  });

  test("leaves pull request rows untinted when no worktree tracks the branch", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as {
          query: string;
          variables: Record<string, unknown>;
        };
        if (body.query.includes("query GitHubViewer")) {
          return response({
            data: {
              viewer: {
                login: "octocat",
                name: "Octo Cat",
                avatarUrl: "https://avatars.example/octocat",
                url: "https://github.com/octocat",
              },
            },
          });
        }
        if (body.query.includes("GitHubPullRequestSearch")) {
          return response({
            data: aliasedSearchData(body.variables, () => ({
              nodes: [rawPullRequest("pull-request-1", "APP-42 Add API")],
              pageInfo: { hasNextPage: false, endCursor: null },
            })),
          });
        }
        throw new Error(`Unexpected query: ${body.query}`);
      }),
    );
    state.worktrees = [
      {
        id: "worktree-other",
        branch: "feature/unrelated",
        highlightColor: "violet",
        updatedAt: new Date("2026-07-16T00:00:00.000Z"),
        codebase: { repositoryId: "codebase-repository-1" },
      },
    ];

    const page = await new GitHubService().pullRequests("MINE", null, {
      first: 1,
    });

    expect(page.items[0]).toMatchObject({
      worktreeId: null,
      worktreeHighlightColor: null,
    });
  });

  test("tints review threads with the worktree on their pull request's branch", async () => {
    const thread = rawReviewThread("thread-1", { author: "octocat" });
    const reviewPullRequest = {
      id: "review-pull-request-1",
      number: 21,
      title: "Review pull request 21",
      url: "https://github.com/acme/widgets/pull/21",
      updatedAt: "2026-07-16T00:00:00.000Z",
      headRefName: "feature/app-42",
      headRepository: { nameWithOwner: "acme/widgets" },
      repository: { nameWithOwner: "acme/widgets" },
      reviewThreads: {
        nodes: [thread],
        pageInfo: { hasNextPage: false, endCursor: null },
      },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as {
          query: string;
          variables: Record<string, unknown>;
        };
        if (body.query.includes("query GitHubViewer")) {
          return response({
            data: {
              viewer: {
                login: "octocat",
                name: "Octo Cat",
                avatarUrl: "https://avatars.example/octocat",
                url: "https://github.com/octocat",
              },
            },
          });
        }
        if (body.query.includes("GitHubReviewThreadPullRequestSearch")) {
          return response({
            data: {
              viewer: { login: "octocat" },
              ...aliasedSearchData(body.variables, () => ({
                nodes: [reviewPullRequest],
                pageInfo: { hasNextPage: false, endCursor: null },
              })),
            },
          });
        }
        if (body.query.includes("GitHubReviewThreadDetails")) {
          return response({
            data: {
              nodes: [
                {
                  id: reviewPullRequest.id,
                  reviewThreads: reviewPullRequest.reviewThreads,
                },
              ],
            },
          });
        }
        throw new Error(`Unexpected query: ${body.query}`);
      }),
    );
    state.worktrees = [
      {
        id: "worktree-1",
        branch: "feature/app-42",
        highlightColor: "emerald",
        updatedAt: new Date("2026-07-16T00:00:00.000Z"),
        codebase: { repositoryId: "codebase-repository-1" },
      },
    ];

    const page = await new GitHubService().reviewThreads();

    expect(page.pullRequests[0]).toMatchObject({
      worktreeId: "worktree-1",
      worktreeHighlightColor: "emerald",
    });
    expect(page.threads[0].pullRequest).toMatchObject({
      worktreeId: "worktree-1",
      worktreeHighlightColor: "emerald",
    });
  });

  test("does not match review threads when GitHub omits the head repository", async () => {
    const thread = rawReviewThread("thread-1", {
      author: "octocat",
      headRepository: null,
    });
    const reviewPullRequest = {
      id: "review-pull-request-1",
      number: 21,
      title: "Review pull request 21",
      url: "https://github.com/acme/widgets/pull/21",
      updatedAt: "2026-07-16T00:00:00.000Z",
      headRefName: "feature/app-42",
      headRepository: null,
      repository: { nameWithOwner: "acme/widgets" },
      reviewThreads: {
        nodes: [thread],
        pageInfo: { hasNextPage: false, endCursor: null },
      },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as {
          query: string;
          variables: Record<string, unknown>;
        };
        if (body.query.includes("query GitHubViewer")) {
          return response({
            data: {
              viewer: {
                login: "octocat",
                name: "Octo Cat",
                avatarUrl: "https://avatars.example/octocat",
                url: "https://github.com/octocat",
              },
            },
          });
        }
        if (body.query.includes("GitHubReviewThreadPullRequestSearch")) {
          return response({
            data: {
              viewer: { login: "octocat" },
              ...aliasedSearchData(body.variables, () => ({
                nodes: [reviewPullRequest],
                pageInfo: { hasNextPage: false, endCursor: null },
              })),
            },
          });
        }
        if (body.query.includes("GitHubReviewThreadDetails")) {
          return response({
            data: {
              nodes: [
                {
                  id: reviewPullRequest.id,
                  reviewThreads: reviewPullRequest.reviewThreads,
                },
              ],
            },
          });
        }
        throw new Error(`Unexpected query: ${body.query}`);
      }),
    );
    state.worktrees = [
      {
        id: "base-worktree",
        branch: "feature/app-42",
        highlightColor: "emerald",
        updatedAt: new Date("2026-07-16T00:00:00.000Z"),
        codebase: { repositoryId: "codebase-repository-1" },
      },
    ];

    const page = await new GitHubService().reviewThreads();

    expect(page.pullRequests[0]).toMatchObject({
      worktreeId: null,
      worktreeHighlightColor: null,
    });
    expect(page.threads[0].pullRequest).toMatchObject({
      worktreeId: null,
      worktreeHighlightColor: null,
    });
  });
});
