import {
  externalPipelineActionsService,
  type ExternalAction,
} from "@/services/gitlab/external-pipeline-actions";
import type {
  GitLabJobView,
  GitLabPipelineView,
  GitLabUserView,
} from "@/services/gitlab/types";
const capabilityRequests = new WeakMap<
  GitLabPipelineView,
  Promise<{ canRetry: boolean; canCancel: boolean }>
>();
function capabilities(service: GitLabService, pipeline: GitLabPipelineView) {
  let request = capabilityRequests.get(pipeline);
  if (!request) {
    request = service.pipelineActionCapabilities(
      pipeline.projectId,
      pipeline.id,
      pipeline,
    );
    capabilityRequests.set(pipeline, request);
  }
  return request;
}
import { serverUrlSettingsService } from "@/services/server-urls/server-urls.service";
import { serverBaseUrl, type ServerUrlKind } from "@/lib/server-urls";
import { withIntegrationConfigurationEvents } from "@/services/integration-configuration-events";
import type { GraphQLContext } from "@/services/graphql-server/graphql-server.service";
import type { GitHubService } from "@/services/github";
import type {
  GitLabMergeRequestScope,
  GitLabPipelineStatus,
  GitLabMergeRequestState,
  GitLabReviewOutcome,
  GitLabService,
} from "@/services/gitlab";

function requireControlPlane(context: GraphQLContext): void {
  if (context.agentId) {
    throw new Error(
      "Agent credentials cannot perform control-plane operations",
    );
  }
}

function checked<T>(context: GraphQLContext, action: () => T): T {
  requireControlPlane(context);
  return action();
}

function requestViewer(
  viewers: WeakMap<GraphQLContext, Promise<string | null>>,
  context: GraphQLContext,
  load: () => Promise<string | null>,
) {
  let viewer = viewers.get(context);
  if (!viewer) {
    viewer = load().catch(() => null);
    viewers.set(context, viewer);
  }
  return viewer;
}

export const createGitLabResolvers = (
  gitLabService: GitLabService,
  gitHubService: GitHubService,
) => {
  const gitHubViewers = new WeakMap<GraphQLContext, Promise<string | null>>();
  const cachedGitHubViewers = new WeakMap<
    GraphQLContext,
    Promise<string | null>
  >();
  const gitLabViewers = new WeakMap<GraphQLContext, Promise<string | null>>();

  async function gitLabOtherAuthor(
    value: { author?: Pick<GitLabUserView, "id" | "username"> | null },
    _args: unknown,
    context: GraphQLContext,
  ) {
    const username = value.author?.username?.trim();
    if (context.agentId || !value.author?.id || !username) return null;
    const viewer = await requestViewer(gitLabViewers, context, async () => {
      const settings = await gitLabService.getSettings();
      return settings.configured ? (settings.viewer?.id ?? null) : null;
    });
    return viewer && viewer !== value.author.id ? username : null;
  }

  return withIntegrationConfigurationEvents(
    {
      SourceControlRequest: {
        __resolveType: (value: { provider?: string; iid?: number }) =>
          value.provider === "GITLAB" || typeof value.iid === "number"
            ? "GitLabMergeRequest"
            : "GitHubPullRequest",
      },
      GitHubPullRequest: {
        provider: () => "GITHUB",
        otherAuthorUsername: async (
          value: {
            authorLogin?: string | null;
            authorViewerCacheOnly?: boolean;
          },
          _args: unknown,
          context: GraphQLContext,
        ) => {
          const author = value.authorLogin?.trim();
          if (context.agentId || !author) return null;
          const viewer = await requestViewer(
            value.authorViewerCacheOnly ? cachedGitHubViewers : gitHubViewers,
            context,
            () =>
              value.authorViewerCacheOnly
                ? gitHubService.cachedViewerLogin()
                : gitHubService.connectedViewerLogin(),
          );
          return viewer && author.toLowerCase() !== viewer.toLowerCase()
            ? author
            : null;
        },
      },
      GitLabMergeRequestDetail: {
        mergeOperation: (value: { projectId: string; iid: number }) =>
          gitLabService.mergeOperation(value.projectId, value.iid),
      },
      GitLabMergeRequest: {
        mergeOperation: (value: { projectId: string; iid: number }) =>
          gitLabService.mergeOperation(value.projectId, value.iid),
        otherAuthorUsername: gitLabOtherAuthor,
        provider: () => "GITLAB",
        number: (value: { iid: number }) => value.iid,
        url: (value: { webUrl: string }) => value.webUrl,
        isDraft: (value: { draft: boolean }) => value.draft,
        headRefName: (value: { sourceBranch: string }) => value.sourceBranch,
        headRefOid: (value: { sha: string }) => value.sha,
      },
      GitLabPipelineMergeRequest: {
        otherAuthorUsername: gitLabOtherAuthor,
      },
      GitLabPipeline: {
        canRetry: (pipeline: GitLabPipelineView) =>
          capabilities(gitLabService, pipeline).then((value) => value.canRetry),
        canCancel: (pipeline: GitLabPipelineView) =>
          capabilities(gitLabService, pipeline).then(
            (value) => value.canCancel,
          ),
        externalExecutions: (pipeline: GitLabPipelineView) =>
          externalPipelineActionsService.executions(
            pipeline.projectId,
            pipeline.id,
          ),
      },
      GitLabJob: {
        kind: (job: GitLabJobView) => job.kind ?? "NATIVE",
        canRetry: (job: GitLabJobView) =>
          job.canRetry ??
          (!job.retried &&
            ["SUCCESS", "FAILED", "CANCELED"].includes(job.status)),
        canCancel: (job: GitLabJobView) => job.canCancel ?? false,
      },
      Query: {
        gitlabWorktreeMergeOperations: (
          _root: unknown,
          args: { worktreeIds: string[] },
          context: GraphQLContext,
        ) =>
          checked(context, () =>
            gitLabService.worktreeMergeOperations(args.worktreeIds),
          ),
        gitlabMergeOperation: (
          _root: unknown,
          args: { projectId: string; iid: number },
          context: GraphQLContext,
        ) =>
          checked(context, () =>
            gitLabService.mergeOperation(args.projectId, args.iid),
          ),
        gitlabReviewerDirectories: (
          _: unknown,
          _args: unknown,
          context: GraphQLContext,
        ) => checked(context, () => gitLabService.reviewerDirectories()),
        externalPipelineActions: (
          _: unknown,
          args: { repositoryId: string },
          context: GraphQLContext,
        ) =>
          checked(context, () =>
            externalPipelineActionsService.configuration(args.repositoryId),
          ),
        externalPipelineExecutions: (
          _: unknown,
          args: { projectId: string; pipelineId: string },
          context: GraphQLContext,
        ) =>
          checked(context, () =>
            externalPipelineActionsService.executions(
              args.projectId,
              args.pipelineId,
            ),
          ),
        gitlabAccessibleProjects: (
          _root: unknown,
          args: { search?: string | null; page?: number; perPage?: number },
          context: GraphQLContext,
        ) =>
          checked(context, () =>
            gitLabService.accessibleProjects(
              args.search,
              args.page,
              args.perPage,
            ),
          ),
        gitlabComments: (
          _root: unknown,
          args: {
            includeOtherAuthors?: boolean | null;
            projectId?: string | null;
            iid?: number | null;
            discussionId?: string | null;
            after?: string | null;
            first?: number | null;
            refresh?: boolean | null;
          },
          context: GraphQLContext,
        ) => checked(context, () => gitLabService.comments(args)),
        gitlabMergeRequestMergeOptions: (
          _root: unknown,
          args: { projectId: string; iid: number; worktreeId?: string | null },
          context: GraphQLContext,
        ) =>
          checked(context, () =>
            gitLabService.mergeOptions(
              args.projectId,
              args.iid,
              args.worktreeId,
            ),
          ),
        sourceControlIntegrationState: async (
          _root: unknown,
          _args: unknown,
          context: GraphQLContext,
        ) =>
          checked(context, async () => {
            const [github, githubWebhooks, gitlab, gitlabWebhooks] =
              await Promise.all([
                gitHubService.getSettings(),
                gitHubService.webhooksEnabled(),
                gitLabService.getSettings(),
                gitLabService.webhooksEnabled(),
              ]);
            return {
              github: {
                provider: "GITHUB",
                configured: github.tokenConfigured,
                webhooksEnabled: githubWebhooks,
                baseUrl: "https://github.com",
              },
              gitlab: {
                provider: "GITLAB",
                configured: gitlab.configured,
                webhooksEnabled: gitlabWebhooks,
                baseUrl: gitlab.baseUrl,
              },
            };
          }),
        gitlabSettings: (
          _root: unknown,
          _args: unknown,
          context: GraphQLContext,
        ) => checked(context, () => gitLabService.getSettings()),
        gitlabWebhooksEnabled: (
          _root: unknown,
          _args: unknown,
          context: GraphQLContext,
        ) => checked(context, () => gitLabService.webhooksEnabled()),
        gitlabProjects: (
          _root: unknown,
          _args: unknown,
          context: GraphQLContext,
        ) => checked(context, () => gitLabService.projects()),
        gitlabAvailableProjects: (
          _root: unknown,
          args: { search?: string | null; page?: number; perPage?: number },
          context: GraphQLContext,
        ) =>
          checked(context, () =>
            gitLabService.availableProjects(
              args.search,
              args.page,
              args.perPage,
            ),
          ),
        gitlabMergeRequests: (
          _root: unknown,
          args: {
            projectScope?: "MANAGED" | "ALL";
            scope: GitLabMergeRequestScope;
            projectId?: string | null;
            state?: GitLabMergeRequestState | null;
            page?: number;
            perPage?: number;
          },
          context: GraphQLContext,
        ) => checked(context, () => gitLabService.mergeRequests(args)),
        gitlabMergeRequest: (
          _root: unknown,
          args: { projectId: string; iid: number },
          context: GraphQLContext,
        ) =>
          checked(context, () =>
            gitLabService.mergeRequest(args.projectId, args.iid),
          ),
        gitlabPipelines: (
          _root: unknown,
          args: {
            scope?: "RELEVANT" | "MINE" | "ALL";
            projectId: string;
            page?: number;
            perPage?: number;
            ref?: string | null;
            status?: GitLabPipelineStatus | null;
            statuses?: GitLabPipelineStatus[] | null;
            source?: string | null;
          },
          context: GraphQLContext,
        ) =>
          checked(context, () =>
            gitLabService.pipelines(
              args.projectId,
              args.page,
              args.perPage,
              args,
            ),
          ),
        gitlabPipeline: (
          _root: unknown,
          args: { projectId: string; pipelineId: string },
          context: GraphQLContext,
        ) =>
          checked(context, () =>
            gitLabService.pipeline(args.projectId, args.pipelineId),
          ),
        gitlabPipelineJobs: (
          _root: unknown,
          args: { projectId: string; pipelineId: string },
          context: GraphQLContext,
        ) =>
          checked(context, () =>
            gitLabService.pipelineJobs(args.projectId, args.pipelineId),
          ),
        gitlabCachedEntries: (
          _root: unknown,
          args: { limit?: number; offset?: number },
          context: GraphQLContext,
        ) =>
          checked(context, () =>
            gitLabService.cachedEntries(args.limit, args.offset),
          ),
        gitlabCachedEntry: (
          _root: unknown,
          args: { id: string },
          context: GraphQLContext,
        ) => checked(context, () => gitLabService.cachedEntry(args.id)),
        gitlabApiCalls: (
          _root: unknown,
          args: { limit?: number; offset?: number },
          context: GraphQLContext,
        ) =>
          checked(context, () =>
            gitLabService.apiCalls(args.limit, args.offset),
          ),
        gitlabWebhookDeliveries: (
          _root: unknown,
          args: { limit?: number; offset?: number },
          context: GraphQLContext,
        ) =>
          checked(context, () =>
            gitLabService.webhookDeliveries(args.limit, args.offset),
          ),
        gitlabCacheTtlOverrides: (
          _root: unknown,
          _args: unknown,
          context: GraphQLContext,
        ) => checked(context, () => gitLabService.cacheTtlOverrides()),
        gitlabRateLimitSnapshots: (
          _root: unknown,
          _args: unknown,
          context: GraphQLContext,
        ) => checked(context, () => gitLabService.rateLimitSnapshots()),
        gitlabAutoRetryRules: (
          _root: unknown,
          { projectId }: { projectId?: string | null },
          context: GraphQLContext,
        ) => checked(context, () => gitLabService.autoRetryRules(projectId)),
      },
      Mutation: {
        refreshGitLabReviewerDirectory: (
          _: unknown,
          args: { projectId: string },
          context: GraphQLContext,
        ) =>
          checked(context, () =>
            gitLabService.refreshReviewerDirectory(args.projectId),
          ),
        deleteGitLabReviewerDirectory: (
          _: unknown,
          args: { projectId: string },
          context: GraphQLContext,
        ) =>
          checked(context, () =>
            gitLabService.deleteReviewerDirectory(args.projectId),
          ),
        saveExternalPipelineActions: (
          _: unknown,
          args: {
            repositoryId: string;
            input: {
              enabled: boolean;
              retryScript: string;
              cancelScript: string;
            };
          },
          context: GraphQLContext,
        ) =>
          checked(context, () =>
            externalPipelineActionsService.saveConfiguration(
              args.repositoryId,
              args.input,
            ),
          ),
        setExternalPipelineSecret: (
          _: unknown,
          args: { repositoryId: string; name: string; value: string },
          context: GraphQLContext,
        ) =>
          checked(context, () =>
            externalPipelineActionsService.setSecret(
              args.repositoryId,
              args.name,
              args.value,
            ),
          ),
        deleteExternalPipelineSecret: (
          _: unknown,
          args: { repositoryId: string; name: string },
          context: GraphQLContext,
        ) =>
          checked(context, () =>
            externalPipelineActionsService.setSecret(
              args.repositoryId,
              args.name,
              null,
            ),
          ),
        runGitLabPipelineAction: (
          _: unknown,
          args: {
            projectId: string;
            pipelineId: string;
            action: ExternalAction;
            jobId?: string | null;
            skipIneligible?: boolean | null;
          },
          context: GraphQLContext,
        ) =>
          checked(context, () =>
            gitLabService.dispatchPipelineAction(
              args.projectId,
              args.pipelineId,
              args.action,
              "MANUAL",
              args.jobId ?? undefined,
              undefined,
              args.skipIneligible ?? false,
            ),
          ),
        submitGitLabMergeRequestMerge: (
          _root: unknown,
          { input }: { input: Parameters<GitLabService["submitMerge"]>[0] },
          context: GraphQLContext,
        ) => checked(context, () => gitLabService.submitMerge(input)),
        cancelGitLabAutoMerge: (
          _root: unknown,
          { projectId, iid }: { projectId: string; iid: number },
          context: GraphQLContext,
        ) =>
          checked(context, () => gitLabService.cancelAutoMerge(projectId, iid)),
        retryGitLabMergeFollowUps: (
          _root: unknown,
          { projectId, iid }: { projectId: string; iid: number },
          context: GraphQLContext,
        ) =>
          checked(context, () =>
            gitLabService.retryMergeFollowUps(projectId, iid),
          ),
        saveGitLabSettings: (
          _root: unknown,
          { input }: { input: Parameters<GitLabService["saveSettings"]>[0] },
          context: GraphQLContext,
        ) => checked(context, () => gitLabService.saveSettings(input)),
        saveGitLabPreferences: (
          _root: unknown,
          { input }: { input: Parameters<GitLabService["savePreferences"]>[0] },
          context: GraphQLContext,
        ) => checked(context, () => gitLabService.savePreferences(input)),
        testGitLabConnection: (
          _root: unknown,
          _args: unknown,
          context: GraphQLContext,
        ) => checked(context, () => gitLabService.testConnection()),
        clearGitLabCredentials: (
          _root: unknown,
          { force }: { force?: boolean },
          context: GraphQLContext,
        ) => checked(context, () => gitLabService.clearCredentials(force)),
        addGitLabProject: (
          _root: unknown,
          { projectId }: { projectId: string },
          context: GraphQLContext,
        ) => checked(context, () => gitLabService.addProject(projectId)),
        removeGitLabProject: (
          _root: unknown,
          { projectId, force }: { projectId: string; force?: boolean },
          context: GraphQLContext,
        ) =>
          checked(context, () => gitLabService.removeProject(projectId, force)),
        configureGitLabProjectWebhook: (
          _root: unknown,
          {
            projectId,
            callbackUrl,
            serverUrlKind,
          }: {
            projectId: string;
            callbackUrl?: string | null;
            serverUrlKind?: ServerUrlKind | null;
          },
          context: GraphQLContext,
        ) =>
          checked(context, async () => {
            const settings = await serverUrlSettingsService.settings({
              requestOrigin: context.requestOrigin,
            });
            const url =
              callbackUrl?.trim() ||
              `${serverBaseUrl(settings, serverUrlKind ?? settings.defaultServerUrlKind)}/api/public/gitlab/webhook`;
            if (!url)
              throw new Error("A public GitLab webhook URL is required");
            return gitLabService.configureProjectWebhook(projectId, url);
          }),
        removeGitLabProjectWebhook: (
          _root: unknown,
          { projectId }: { projectId: string },
          context: GraphQLContext,
        ) =>
          checked(context, () => gitLabService.removeProjectWebhook(projectId)),
        createGitLabMergeRequest: (
          _root: unknown,
          {
            input,
          }: { input: Parameters<GitLabService["createMergeRequest"]>[0] },
          context: GraphQLContext,
        ) => checked(context, () => gitLabService.createMergeRequest(input)),
        updateGitLabMergeRequest: (
          _root: unknown,
          {
            input,
          }: { input: Parameters<GitLabService["updateMergeRequest"]>[0] },
          context: GraphQLContext,
        ) => checked(context, () => gitLabService.updateMergeRequest(input)),
        submitGitLabReview: (
          _root: unknown,
          {
            input,
          }: {
            input: {
              projectId: string;
              iid: number;
              outcome: GitLabReviewOutcome;
              body?: string | null;
            };
          },
          context: GraphQLContext,
        ) => checked(context, () => gitLabService.submitReview(input)),
        replyToGitLabDiscussion: (
          _root: unknown,
          {
            input,
            body,
          }: {
            input: { projectId: string; iid: number; discussionId: string };
            body: string;
          },
          context: GraphQLContext,
        ) =>
          checked(context, () =>
            gitLabService.replyToDiscussion({ ...input, body }),
          ),
        setGitLabDiscussionResolved: (
          _root: unknown,
          {
            input,
            resolved,
          }: {
            input: { projectId: string; iid: number; discussionId: string };
            resolved: boolean;
          },
          context: GraphQLContext,
        ) =>
          checked(context, () =>
            gitLabService.setDiscussionResolved({ ...input, resolved }),
          ),
        mergeGitLabMergeRequest: (
          _root: unknown,
          {
            input,
          }: { input: Parameters<GitLabService["mergeMergeRequest"]>[0] },
          context: GraphQLContext,
        ) => checked(context, () => gitLabService.mergeMergeRequest(input)),
        createGitLabPipeline: (
          _root: unknown,
          {
            projectId,
            ref,
            variables,
          }: {
            projectId: string;
            ref: string;
            variables?: Array<{ key: string; value: string }>;
          },
          context: GraphQLContext,
        ) =>
          checked(context, () =>
            gitLabService.createPipeline(projectId, ref, variables),
          ),
        retryGitLabPipeline: (
          _root: unknown,
          { projectId, pipelineId }: { projectId: string; pipelineId: string },
          context: GraphQLContext,
        ) =>
          checked(context, () =>
            gitLabService.retryPipeline(projectId, pipelineId),
          ),
        cancelGitLabPipeline: (
          _root: unknown,
          { projectId, pipelineId }: { projectId: string; pipelineId: string },
          context: GraphQLContext,
        ) =>
          checked(context, () =>
            gitLabService.cancelPipeline(projectId, pipelineId),
          ),
        retryGitLabJob: (
          _root: unknown,
          { projectId, jobId }: { projectId: string; jobId: string },
          context: GraphQLContext,
        ) => checked(context, () => gitLabService.retryJob(projectId, jobId)),
        updateGitLabCacheTtl: (
          _root: unknown,
          { ttlMinutes }: { ttlMinutes: number },
          context: GraphQLContext,
        ) => checked(context, () => gitLabService.updateCacheTtl(ttlMinutes)),
        clearGitLabCache: (
          _root: unknown,
          _args: unknown,
          context: GraphQLContext,
        ) => checked(context, () => gitLabService.clearCache()),
        deleteGitLabCachedEntry: (
          _root: unknown,
          { id }: { id: string },
          context: GraphQLContext,
        ) => checked(context, () => gitLabService.deleteCachedEntry(id)),
        saveGitLabCacheTtlOverride: (
          _root: unknown,
          { operation, ttlSeconds }: { operation: string; ttlSeconds: number },
          context: GraphQLContext,
        ) =>
          checked(context, () =>
            gitLabService.saveCacheTtlOverride(operation, ttlSeconds),
          ),
        deleteGitLabCacheTtlOverride: (
          _root: unknown,
          { operation }: { operation: string },
          context: GraphQLContext,
        ) =>
          checked(context, () =>
            gitLabService.deleteCacheTtlOverride(operation),
          ),
        saveGitLabAutoRetryRule: (
          _root: unknown,
          {
            input,
          }: { input: Parameters<GitLabService["saveAutoRetryRule"]>[0] },
          context: GraphQLContext,
        ) => checked(context, () => gitLabService.saveAutoRetryRule(input)),
        deleteGitLabAutoRetryRule: (
          _root: unknown,
          { id }: { id: string },
          context: GraphQLContext,
        ) => checked(context, () => gitLabService.deleteAutoRetryRule(id)),
      },
      Subscription: {
        gitlabPipelineStatusChanged: {
          subscribe: (
            _root: unknown,
            _args: unknown,
            context: GraphQLContext,
          ) => {
            requireControlPlane(context);
            return gitLabService.subscribePipelineStatuses();
          },
        },
      },
    },
    "gitlab",
    [
      "saveGitLabSettings",
      "saveGitLabPreferences",
      "clearGitLabCredentials",
      "addGitLabProject",
      "removeGitLabProject",
      "configureGitLabProjectWebhook",
      "removeGitLabProjectWebhook",
    ],
  );
};
