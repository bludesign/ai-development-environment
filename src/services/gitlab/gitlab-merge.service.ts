import "server-only";
import {
  mergeBaseBranchUpdateOptions,
  prepareBaseBranchUpdates,
  completeBaseBranchUpdates,
  baseBranchUpdateResults,
} from "@/services/worktrees/merge-base-branch-updates";

import { randomUUID } from "node:crypto";
import { normalizeGitOrigin } from "@ai-development-environment/agent-contract/codebases";
import { getPrismaClient } from "@/data/prisma-client";
import {
  mergeReservationBlockedReason,
  recoverMergeReservations,
} from "@/services/operation-locks/operation-locks.service";
import { isCodebaseBusyError } from "@/lib/codebase-busy";
import { isDefaultWorktreeBranch } from "@/lib/default-branches";
import type { GitLabMergeOperation } from "@/generated/prisma/client";
import {
  validateMergeFollowUps,
  completeMergeTicketFollowUp,
  autoMergeTicketTransitionWarning,
} from "@/services/worktrees/merge-follow-ups";
import type { WorktreesService } from "@/services/worktrees";
import type { JiraService } from "@/services/jira";
import type { AgentControlService } from "@/services/agent-control";
import type { WorkflowsService } from "@/services/workflows";
import {
  isUnknownMergeOutcome,
  type BulkMergeReview,
  unknownMergeOutcome,
} from "@/services/worktrees/bulk-merge-review";
import {
  advancePostMergeSwitch,
  getPostMergeSwitchOptions,
  postMergeSwitchView,
  preparePostMergeSwitch,
  retryPostMergeSwitch,
  updatePostMergeSwitchSource,
} from "@/services/worktrees/post-merge-switch";
import { publishIntegrationConfiguration } from "@/services/integration-configuration-events";
import { GitLabRequestError, type GitLabService } from "./gitlab.service";
import {
  advanceMergeSync,
  MergeSyncNotSubmittedError,
  cancelMergeSync,
  MANAGED_MERGE_STATES,
  LEGACY_CODEBASE_BUSY_MESSAGE,
  isTransientMergeError,
  mergeConflictWorkflowOptions,
  mergeSyncUnavailableReason,
  prepareMergeSync,
  withMergeSyncLock,
} from "@/services/worktrees/merge-branch-sync";
import type {
  GitLabMergeOptions,
  GitLabMergeOperationView,
  GitLabMergeRequestView,
  GitLabMergeResult,
  SubmitGitLabMergeRequestMergeInput,
} from "./types";

const ACTIVE_STATES = [
  "PREPARING",
  "WAITING",
  "POST_MERGE",
  ...MANAGED_MERGE_STATES,
];
const TERMINAL_JOBS = new Set([
  "SUCCEEDED",
  "FAILED",
  "CANCELLED",
  "TIMED_OUT",
]);

export function gitLabMergeOperationView(
  row: GitLabMergeOperation,
): GitLabMergeOperationView {
  return {
    id: row.id,
    projectId: row.projectId,
    iid: row.iid,
    postMergeSwitch: postMergeSwitchView(row.postMergeSwitchJson),
    baseBranchUpdateResults: baseBranchUpdateResults(row.baseBranchUpdatesJson),
    state: row.state,
    autoMerge: row.autoMerge,
    autoSync: row.autoSync ?? false,
    worktreeId: row.worktreeId,
    ticketKey: row.ticketKey,
    lastError: row.lastError,
    mergeConfirmedAt: row.mergeConfirmedAt?.toISOString() ?? null,
    ticketMovedAt: row.ticketMovedAt?.toISOString() ?? null,
    worktreeDeletedAt: row.worktreeDeletedAt?.toISOString() ?? null,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function gitLabMergeBlocker(
  mr: GitLabMergeRequestView,
  permitted: boolean,
  automatic = false,
): string | null {
  if (mr.state !== "OPENED")
    return mr.state === "MERGED"
      ? "This merge request is already merged."
      : "This merge request is not open.";
  if (!permitted) return "Your GitLab account cannot merge this request.";
  if (mr.draft) return "Mark this merge request ready before merging.";
  if (mr.hasConflicts) return "Resolve the merge conflicts first.";
  if (mr.mergeWhenPipelineSucceeds) return "Auto-merge is already enabled.";
  const status = mr.detailedMergeStatus;
  if (status === "mergeable") return null;
  const reasons: Record<string, string> = {
    checking: "GitLab is checking merge readiness. Refresh to try again.",
    unchecked: "GitLab has not finished checking merge readiness.",
    approvals_syncing: "GitLab is updating approvals. Refresh to try again.",
    ci_still_running: "The pipeline is still running.",
    ci_must_pass: "The required pipeline must pass.",
    not_approved: "Required approvals are missing.",
    requested_changes: "A reviewer requested changes.",
    discussions_not_resolved: "Resolve the blocking discussions first.",
    conflict: "Resolve the merge conflicts first.",
    need_rebase: "Rebase the source branch before merging.",
    draft_status: "Mark this merge request ready before merging.",
    not_open: "This merge request is not open.",
    merge_time: "The scheduled merge time has not arrived.",
    blocked_status: "GitLab merge requirements are not yet satisfied.",
    policies_denied: "A project policy blocks this merge.",
  };
  if (
    automatic &&
    [
      "ci_still_running",
      "ci_must_pass",
      "not_approved",
      "discussions_not_resolved",
      "merge_time",
      "blocked_status",
    ].includes(status)
  )
    return null;
  return (
    reasons[status] ??
    "GitLab has not confirmed that this request can merge. Open it in GitLab for details."
  );
}

/** Coordinates native GitLab merging; it never performs a local merge or bypasses project rules. */
export class GitLabMergeService {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private rerun = false;
  private readonly tails = new Map<string, Promise<void>>();

  constructor(
    private readonly gitlab: GitLabService,
    private readonly worktrees: WorktreesService,
    private readonly jira: JiraService,
    private readonly agents: AgentControlService,
    private readonly workflows?: WorkflowsService,
  ) {
    gitlab.setMergeCoordinator(this);
    agents.registerCompletionObserver(async (job) => {
      if (job.codebaseId) this.wake();
    });
    agents.registerConnectionHandler(async () => this.wake());
    agents.registerBuildAdmissionGuard?.((id) =>
      this.adoptNativeAutoMergeForWorktree(id),
    );
  }

  startRuntime() {
    this.wake();
  }

  wake() {
    if (this.running) {
      this.rerun = true;
      return;
    }
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.reconcile(), 0);
    this.timer.unref();
  }

  private async locked<T>(key: string, action: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.tails.set(key, next);
    await previous;
    try {
      return await action();
    } finally {
      release();
      if (this.tails.get(key) === next) this.tails.delete(key);
    }
  }

  private async instance() {
    const settings = await this.gitlab.getSettings();
    if (!settings.configured || !settings.baseUrl)
      throw new Error("GitLab is not configured.");
    return settings.baseUrl;
  }

  private async record(projectId: string, iid: number) {
    const instanceUrl = await this.instance();
    return (await getPrismaClient()).gitLabMergeOperation.findUnique({
      where: { instanceUrl_projectId_iid: { instanceUrl, projectId, iid } },
    });
  }

  async operation(projectId: string, iid: number) {
    const row = await this.record(projectId, iid);
    return row ? gitLabMergeOperationView(row) : null;
  }

  async worktreeMergeOperations(
    worktreeIds: string[],
  ): Promise<GitLabMergeOperationView[]> {
    const ids = [...new Set(worktreeIds)];
    if (!ids.length) return [];
    const settings = await this.gitlab.getSettings();
    if (!settings.configured || !settings.baseUrl) return [];
    const rows = await (
      await getPrismaClient()
    ).gitLabMergeOperation.findMany({
      where: {
        instanceUrl: settings.baseUrl,
        worktreeId: { in: ids },
        postMergeSwitchJson: { not: null },
        state: { notIn: ["COMPLETED", "CANCELED", "CANCELLED"] },
      },
      orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
    });
    return rows.map(gitLabMergeOperationView);
  }

  private async context(
    mr: GitLabMergeRequestView,
    worktreeId?: string | null,
  ) {
    const prisma = await getPrismaClient();
    const [project, source] = await Promise.all([
      this.gitlab.mergeProject(mr.projectId),
      mr.sourceProjectId
        ? this.gitlab.mergeProject(mr.sourceProjectId).catch(() => null)
        : Promise.resolve(null),
    ]);
    const sourceOrigin = source
      ? normalizeGitOrigin(source.web_url).canonicalOrigin
      : null;
    const worktree = sourceOrigin
      ? await prisma.worktree.findFirst({
          where: {
            ...(worktreeId ? { id: worktreeId } : {}),
            missingAt: null,
            branch: mr.sourceBranch,
            codebase: { repository: { canonicalOrigin: sourceOrigin } },
          },
          orderBy: { updatedAt: "desc" },
          include: { codebase: { include: { repository: true } } },
        })
      : null;
    if (worktreeId && !worktree)
      throw new Error(
        "The worktree no longer matches the merge request source project and branch.",
      );
    const branchTicket = worktree
      ? await this.worktrees.ticketKeyForWorktree(worktree.id, mr.sourceBranch)
      : null;
    const ticketKey =
      mr.title.match(/\b([A-Z][A-Z0-9_]*-\d+)\b/)?.[1] ??
      branchTicket ??
      mr.sourceBranch.match(/\b([A-Z][A-Z0-9_]*-\d+)\b/)?.[1] ??
      null;
    const ticketProject = ticketKey
      ? await prisma.jiraProject.findUnique({
          where: { key: ticketKey.split("-")[0]! },
          select: { doneStatusId: true },
        })
      : null;
    return {
      projectPath: project.path_with_namespace,
      targetOrigin: normalizeGitOrigin(project.web_url).canonicalOrigin,
      targetMergeMethod: project.merge_method,
      automaticRebaseEnabled: project.automatic_rebase_enabled,
      sourceOrigin,
      worktree,
      ticketKey,
      ticketDoneStatusConfigured: Boolean(ticketProject?.doneStatusId),
    };
  }

  async summary(mr: GitLabMergeRequestView) {
    const context = await this.context(mr);
    return {
      projectPath: context.projectPath,
      sourceOrigin: context.sourceOrigin,
      worktreeId: context.worktree?.id ?? null,
      worktreeHighlightColor: context.worktree?.highlightColor ?? null,
      ticketKey: context.ticketKey,
      mergeOperation: await this.operation(mr.projectId, mr.iid),
    };
  }

  async options(
    projectId: string,
    iid: number,
    worktreeId?: string | null,
  ): Promise<GitLabMergeOptions> {
    const {
      mr,
      project,
      canMerge,
      autoMergeUserId,
      removeSourceBranch,
      forceRemoveSourceBranch,
    } = await this.gitlab.mergeReadiness(projectId, iid);
    const [context, saved, settings] = await Promise.all([
      this.context(mr, mr.state === "MERGED" ? null : worktreeId),
      this.record(projectId, iid),
      this.gitlab.getSettings(),
    ]);
    const viewerId = settings.viewer?.id;
    const canCancel =
      canMerge ||
      Boolean(
        viewerId && (viewerId === mr.author.id || viewerId === autoMergeUserId),
      );
    const squashPolicy = project.squash_option ?? "default_off";
    const editable = squashPolicy !== "always" && squashPolicy !== "never";
    const autoSyncBlockedReason = await mergeSyncUnavailableReason(
      context.worktree?.id,
    );
    const conflictOptions = await mergeConflictWorkflowOptions(
      context.worktree?.id,
      saved?.syncStateJson,
    );
    const autoSyncRequiresConflictWorkflow =
      mr.hasConflicts || mr.detailedMergeStatus === "conflict";
    const canResolveConflicts =
      !autoSyncRequiresConflictWorkflow ||
      conflictOptions.mergeConflictWorkflows.length > 0;
    const managed = Boolean(
      saved?.autoMerge &&
      saved.worktreeId &&
      !["COMPLETED", "CANCELED"].includes(saved.state) &&
      !saved.mergeConfirmedAt,
    );
    if (context.sourceOrigin)
      await recoverMergeReservations(
        context.sourceOrigin,
        mr.sourceBranch,
        async (recovery?: {
          provider?: string;
          projectId?: string;
          iid?: number;
        }) =>
          recovery?.provider === "GITLAB" &&
          recovery.projectId === projectId &&
          recovery.iid === iid &&
          mr.state !== "OPENED",
      );
    const localBlocker = context.sourceOrigin
      ? await mergeReservationBlockedReason(
          context.sourceOrigin,
          mr.sourceBranch,
        )
      : null;
    return {
      ...conflictOptions,
      autoSyncRequiresConflictWorkflow,
      ...(await getPostMergeSwitchOptions(
        mr.state === "MERGED"
          ? (saved?.worktreeId ?? null)
          : (context.worktree?.id ?? null),
        context.targetOrigin,
        mr.targetBranch,
        saved?.postMergeSwitchJson,
      )),
      canAutoMergeWithSync:
        !autoSyncBlockedReason &&
        canMerge &&
        mr.state === "OPENED" &&
        !mr.draft &&
        canResolveConflicts,
      autoSyncBlockedReason:
        autoSyncBlockedReason ??
        (canResolveConflicts
          ? null
          : conflictOptions.conflictWorkflowBlockedReason),
      defaultAutoSync: saved?.autoSync ?? false,
      projectId,
      iid,
      baseBranchUpdateOptions: await mergeBaseBranchUpdateOptions(
        context.worktree,
        saved?.baseBranchUpdatesJson,
      ),
      title: mr.title,
      state: mr.state,
      sha: mr.sha,
      sourceBranch: mr.sourceBranch,
      targetBranch: mr.targetBranch,
      mergeMethod: project.merge_method ?? "merge",
      squashPolicy,
      squash: editable
        ? (saved?.squash ?? settings.defaultSquash)
        : squashPolicy === "always",
      removeSourceBranch:
        forceRemoveSourceBranch ||
        (saved?.removeSourceBranch ?? removeSourceBranch),
      canRemoveSourceBranch:
        !forceRemoveSourceBranch && Boolean(mr.sourceProjectId),
      canMerge: !gitLabMergeBlocker(mr, canMerge) && !localBlocker,
      canAutoMerge: !gitLabMergeBlocker(
        context.worktree ? { ...mr, mergeWhenPipelineSucceeds: false } : mr,
        canMerge,
        true,
      ),
      canCancelAutoMerge:
        mr.state === "OPENED" &&
        (managed || (mr.mergeWhenPipelineSucceeds && canCancel)),
      autoMergeEnabled: mr.mergeWhenPipelineSucceeds,
      mergeBlockedReason: gitLabMergeBlocker(mr, canMerge) ?? localBlocker,
      autoMergeBlockedReason: gitLabMergeBlocker(mr, canMerge, true),
      mergeCommitMessage: saved?.mergeCommitMessage ?? null,
      squashCommitMessage: saved?.squashCommitMessage ?? null,
      worktreeId:
        mr.state === "MERGED"
          ? (saved?.worktreeId ?? null)
          : (context.worktree?.id ?? null),
      worktreeFolder:
        mr.state === "MERGED"
          ? (saved?.worktreeFolder ?? null)
          : (context.worktree?.folder ?? null),
      canDeleteWorktree:
        mr.state === "OPENED" &&
        Boolean(context.worktree && !context.worktree.primary),
      ticketKey: context.ticketKey,
      ticketDoneStatusConfigured: context.ticketDoneStatusConfigured,
      defaultMoveTicketToDone:
        saved?.moveTicketToDone ?? settings.defaultMoveTicketToDone,
      defaultDeleteWorktree:
        saved?.deleteWorktree ?? settings.defaultDeleteWorktree,
      operation: saved ? gitLabMergeOperationView(saved) : null,
    };
  }

  private async result(
    projectId: string,
    iid: number,
  ): Promise<GitLabMergeResult> {
    const [mergeRequest, operation] = await Promise.all([
      this.gitlab.mergeRequestState(projectId, iid),
      this.operation(projectId, iid),
    ]);
    return {
      mergeRequest,
      operation,
      postMergeError: operation?.mergeConfirmedAt ? operation.lastError : null,
    };
  }

  async submit(
    input: SubmitGitLabMergeRequestMergeInput,
    review?: BulkMergeReview,
  ): Promise<GitLabMergeResult> {
    const instanceUrl = await this.instance();
    if (
      review &&
      (review.instanceUrl !== instanceUrl || input.autoMerge || input.autoSync)
    )
      throw new MergeSyncNotSubmittedError(
        "The reviewed GitLab instance or merge settings changed.",
      );
    return this.locked(
      `${instanceUrl}:${input.projectId}:${input.iid}`,
      async () => {
        const prisma = await getPrismaClient();
        const options = await this.options(
          input.projectId,
          input.iid,
          input.worktreeId,
        );
        const saved = await this.record(input.projectId, input.iid);
        if (
          review &&
          (!options.canMerge ||
            options.sha !== review.headSha ||
            options.sourceBranch !== review.sourceBranch ||
            options.targetBranch !== review.targetBranch ||
            options.worktreeId !== input.worktreeId ||
            saved?.mergeConfirmedAt ||
            (saved && ACTIVE_STATES.includes(saved.state)))
        )
          throw new MergeSyncNotSubmittedError(
            options.mergeBlockedReason ??
              "The reviewed GitLab request, worktree or merge readiness changed.",
          );
        if (
          review &&
          input.removeSourceBranch === false &&
          !options.canRemoveSourceBranch &&
          options.removeSourceBranch
        )
          throw new MergeSyncNotSubmittedError(
            "GitLab now requires deleting the source branch. Review the merge settings again.",
          );
        if (
          saved?.mergeConfirmedAt ||
          (saved && ACTIVE_STATES.includes(saved.state))
        )
          return this.result(input.projectId, input.iid);
        if (!input.sha || input.sha !== options.sha)
          throw new Error(
            "The source commit changed. Refresh the merge sheet and review the new commit before merging.",
          );
        if (input.autoSync && !input.autoMerge)
          throw new Error("Branch syncing requires Auto Merge.");
        if (
          !input.autoSync &&
          (input.conflictWorkflowId ||
            input.conflictWorkflowChoice ||
            input.pipelineWorkflowId ||
            input.pipelineWorkflowChoice)
        )
          throw new Error(
            "Automatic workflow resolution requires Auto sync branch.",
          );
        if (
          input.autoSync
            ? !options.canAutoMergeWithSync
            : input.autoMerge
              ? !options.canAutoMerge
              : !options.canMerge
        )
          throw new Error(
            (input.autoSync
              ? options.autoSyncBlockedReason
              : input.autoMerge
                ? options.autoMergeBlockedReason
                : options.mergeBlockedReason) ??
              "GitLab cannot merge this request.",
          );
        const squash = input.squash ?? options.squash;
        if (
          (options.squashPolicy === "always" && !squash) ||
          (options.squashPolicy === "never" && squash)
        )
          throw new Error(
            "The squash option no longer matches project policy.",
          );
        validateMergeFollowUps(input, options, "merge request");
        const baseBranchUpdatesJson = await prepareBaseBranchUpdates(
          options.worktreeId,
          input.baseBranchUpdate,
          saved?.baseBranchUpdatesJson,
        );
        const mr = await this.gitlab.mergeRequestState(
          input.projectId,
          input.iid,
        );
        const context = await this.context(mr, input.worktreeId);
        if (
          review &&
          (mr.sha !== review.headSha ||
            mr.sourceBranch !== review.sourceBranch ||
            mr.targetBranch !== review.targetBranch ||
            context.sourceOrigin !== review.sourceOrigin)
        )
          throw new MergeSyncNotSubmittedError(
            "The reviewed GitLab source or target changed.",
          );
        const preparedSwitch = await preparePostMergeSwitch(
          options.worktreeId,
          {
            origin: context.targetOrigin,
            branch: mr.targetBranch,
            sourceBranch: mr.sourceBranch,
            sourceSha: input.sha,
          },
          Boolean(input.switchToDefaultBranch),
        );
        const postMergeSwitchJson = preparedSwitch
          ? JSON.stringify({
              ...(JSON.parse(preparedSwitch) as object),
              // A later policy change must not authorize treating a rewritten
              // result as the original source commit.
              gitlabFastForwardSourceShaAllowed:
                context.targetMergeMethod === "ff" &&
                context.automaticRebaseEnabled === false &&
                !squash,
            })
          : null;
        if (
          input.autoMerge &&
          context.worktree &&
          isDefaultWorktreeBranch(context.worktree)
        )
          throw new Error("Auto Merge is not available for default branches");
        const removeSourceBranch = options.canRemoveSourceBranch
          ? (input.removeSourceBranch ?? options.removeSourceBranch)
          : options.removeSourceBranch;
        const data = {
          manualMergeReviewJson: review ? JSON.stringify(review) : null,
          state: "PREPARING",
          autoSync: false,
          syncStateJson: null as string | null,
          baseBranchUpdatesJson,
          postMergeSwitchJson,
          sourceProjectId: mr.sourceProjectId ?? null,
          sourceOrigin: context.sourceOrigin,
          branch: mr.sourceBranch,
          sha: input.sha,
          autoMerge: input.autoMerge ?? false,
          squash,
          removeSourceBranch,
          mergeCommitMessage: input.mergeCommitMessage?.trim() || null,
          squashCommitMessage: input.squashCommitMessage?.trim() || null,
          worktreeId: options.worktreeId,
          worktreeFolder: options.worktreeFolder,
          deleteWorktree: input.deleteWorktree ?? false,
          moveTicketToDone: input.moveTicketToDone ?? false,
          ticketKey: options.ticketKey,
          mergeConfirmedAt: null,
          ticketMovedAt: null,
          worktreeDeletedAt: null,
          deleteJobId: null,
          deleteRequestId: null,
          lastError: null,
        };
        if (input.autoSync) {
          if (!options.worktreeId)
            throw new Error(
              "A matching linked worktree is required to sync before merging.",
            );
          return withMergeSyncLock(options.worktreeId, async () => {
            if (saved?.autoSync)
              await cancelMergeSync(
                saved.syncStateJson,
                this.agents,
                this.workflows,
              );
            const ready = await this.gitlab.managedMergeReadiness(
              input.projectId,
              input.iid,
            );
            if (
              ready.headSha !== input.sha ||
              ready.state !== "OPEN" ||
              ready.blocker
            )
              throw new Error(
                ready.blocker ?? "The reviewed source commit changed.",
              );
            const syncStateJson = await prepareMergeSync(
              options.worktreeId!,
              ready,
              { provider: "GITLAB", id: saved?.id ?? "new" },
              input,
              saved?.syncStateJson,
            );
            const managedData = {
              ...data,
              autoSync: true,
              syncStateJson,
              state: "SYNCING",
            };
            const row = await prisma.gitLabMergeOperation.upsert({
              where: {
                instanceUrl_projectId_iid: {
                  instanceUrl,
                  projectId: input.projectId,
                  iid: input.iid,
                },
              },
              create: {
                id: randomUUID(),
                instanceUrl,
                projectId: input.projectId,
                iid: input.iid,
                ...managedData,
              },
              update: managedData,
            });
            try {
              if (ready.nativeAutoMerge)
                await this.gitlab.cancelAutoMergeDirect(
                  input.projectId,
                  input.iid,
                );
            } catch (error) {
              await prisma.gitLabMergeOperation.update({
                where: { id: row.id },
                data: { state: "ACTION_REQUIRED", lastError: String(error) },
              });
              this.changed(row);
              throw error;
            }
            const ticketTransitionError =
              await autoMergeTicketTransitionWarning(
                this.jira,
                options.ticketKey,
              );
            this.changed(row);
            this.wake();
            return {
              ...(await this.result(input.projectId, input.iid)),
              ticketTransitionError,
            };
          });
        }
        if (input.autoMerge && options.worktreeId) {
          let remote = mr;
          if (remote.mergeWhenPipelineSucceeds) {
            await this.gitlab.cancelAutoMergeDirect(input.projectId, input.iid);
            remote = await this.gitlab.mergeRequestState(
              input.projectId,
              input.iid,
            );
            if (remote.mergeWhenPipelineSucceeds)
              throw new Error(
                "Native Auto Merge is still enabled for this worktree.",
              );
          }
          let row = await prisma.gitLabMergeOperation.upsert({
            where: {
              instanceUrl_projectId_iid: {
                instanceUrl,
                projectId: input.projectId,
                iid: input.iid,
              },
            },
            create: {
              id: randomUUID(),
              instanceUrl,
              projectId: input.projectId,
              iid: input.iid,
              ...data,
              state: "WAITING_REQUIREMENTS",
            },
            update: { ...data, state: "WAITING_REQUIREMENTS" },
          });
          if (remote.state === "MERGED") {
            row = await this.observe(row, remote);
            if (row.mergeConfirmedAt) await this.followUps(row);
          }
          const ticketTransitionError =
            remote.state !== "MERGED"
              ? await autoMergeTicketTransitionWarning(
                  this.jira,
                  options.ticketKey,
                )
              : null;
          this.changed(row);
          this.wake();
          return {
            ...(await this.result(input.projectId, input.iid)),
            ticketTransitionError,
          };
        }
        let row = await prisma.gitLabMergeOperation.upsert({
          where: {
            instanceUrl_projectId_iid: {
              instanceUrl,
              projectId: input.projectId,
              iid: input.iid,
            },
          },
          create: {
            id: randomUUID(),
            instanceUrl,
            projectId: input.projectId,
            iid: input.iid,
            ...data,
          },
          update: data,
        });
        let providerResponded = false;
        try {
          const mergeInput = { ...input, squash, removeSourceBranch };
          const remote = await (review
            ? this.gitlab.mergeMergeRequestDirect(mergeInput, review)
            : this.gitlab.mergeMergeRequestDirect(mergeInput));
          providerResponded = true;
          row = await this.observe(row, remote);
        } catch (error) {
          if (review && error instanceof MergeSyncNotSubmittedError) {
            row = await prisma.gitLabMergeOperation.update({
              where: { id: row.id },
              data: { state: "ACTION_REQUIRED", lastError: error.message },
            });
            this.changed(row);
            throw error;
          }
          // A timeout can occur after GitLab accepted the merge. Resolve from fresh state, never resubmit.
          try {
            row = await this.observe(
              row,
              await this.gitlab.mergeRequestState(input.projectId, input.iid),
            );
          } catch {
            row = await prisma.gitLabMergeOperation.update({
              where: { id: row.id },
              data: {
                lastError: String(
                  error instanceof Error ? error.message : error,
                ),
              },
            });
          }
          if (!row.mergeConfirmedAt && row.state !== "WAITING") {
            if (
              error instanceof GitLabRequestError &&
              error.statusCode &&
              error.statusCode >= 400 &&
              error.statusCode < 500 &&
              error.statusCode !== 429 &&
              (!review || !isUnknownMergeOutcome(error))
            ) {
              await prisma.gitLabMergeOperation.update({
                where: { id: row.id },
                data: { state: "ACTION_REQUIRED", lastError: error.message },
              });
            }
            this.wake();
            throw review && providerResponded
              ? unknownMergeOutcome(error)
              : error;
          }
        }
        try {
          if (row.mergeConfirmedAt) await this.followUps(row);
          this.changed(row);
          this.wake();
          return await this.result(input.projectId, input.iid);
        } catch (error) {
          if (!review || isUnknownMergeOutcome(error)) throw error;
          this.wake();
          throw unknownMergeOutcome(error);
        }
      },
    );
  }

  private changed(row: GitLabMergeOperation) {
    publishIntegrationConfiguration("gitlab");
    if (row.worktreeId) this.worktrees.publishAutomationChange(row.worktreeId);
  }

  private async observe(
    row: GitLabMergeOperation,
    mr: GitLabMergeRequestView,
  ): Promise<GitLabMergeOperation> {
    const prisma = await getPrismaClient();
    if (mr.state === "MERGED") {
      const matches = this.matchesReviewedSource(row, mr);
      return prisma.gitLabMergeOperation.update({
        where: { id: row.id },
        data: {
          state: !matches
            ? "ACTION_REQUIRED"
            : row.state === "COMPLETED"
              ? "COMPLETED"
              : "POST_MERGE",
          mergeConfirmedAt: row.mergeConfirmedAt ?? new Date(),
          lastError: matches
            ? null
            : "GitLab merged a different source project, branch or commit. The selected follow-ups require manual review.",
        },
      });
    }
    if (!this.matchesReviewedSource(row, mr)) {
      if (mr.mergeWhenPipelineSucceeds && !row.manualMergeReviewJson) {
        await this.gitlab.cancelAutoMergeDirect(row.projectId, row.iid);
        const fresh = await this.gitlab.mergeRequestState(
          row.projectId,
          row.iid,
        );
        if (fresh.state === "MERGED") return this.observe(row, fresh);
        if (fresh.mergeWhenPipelineSucceeds)
          throw new Error(
            "The source commit changed, but GitLab auto-merge is still enabled. Cancellation will be retried; open the merge request in GitLab to review its state.",
          );
      }
      return prisma.gitLabMergeOperation.update({
        where: { id: row.id },
        data: {
          state: "ACTION_REQUIRED",
          lastError: row.manualMergeReviewJson
            ? "The reviewed GitLab source or target changed. Check the merge request in GitLab."
            : "The source commit changed. Review the new commit before enabling auto-merge again.",
        },
      });
    }
    if (mr.state !== "OPENED")
      return prisma.gitLabMergeOperation.update({
        where: { id: row.id },
        data: {
          state: "ACTION_REQUIRED",
          lastError: "The merge request closed without merging.",
        },
      });
    if (row.autoMerge && mr.mergeWhenPipelineSucceeds)
      return prisma.gitLabMergeOperation.update({
        where: { id: row.id },
        data: { state: "WAITING", lastError: null },
      });
    if (
      row.state === "PREPARING" &&
      Date.now() - row.updatedAt.getTime() < 120_000
    )
      return row;
    return prisma.gitLabMergeOperation.update({
      where: { id: row.id },
      data: {
        state: "ACTION_REQUIRED",
        lastError: row.autoMerge
          ? "GitLab auto-merge is no longer enabled. Review and enable it again."
          : "GitLab has not confirmed this merge. Refresh and review its state before retrying.",
      },
    });
  }

  private matchesReviewedSource(
    row: GitLabMergeOperation,
    mr: GitLabMergeRequestView,
  ) {
    const review = row.manualMergeReviewJson
      ? (JSON.parse(row.manualMergeReviewJson) as BulkMergeReview)
      : null;
    return (
      row.sha === mr.sha &&
      row.branch === mr.sourceBranch &&
      row.sourceProjectId === (mr.sourceProjectId ?? null) &&
      (!review || review.targetBranch === mr.targetBranch)
    );
  }

  async bulkMergeFollowUp(
    instanceUrl: string,
    projectId: string,
    iid: number,
    itemId: string,
  ) {
    const row = await (
      await getPrismaClient()
    ).gitLabMergeOperation.findUnique({
      where: { instanceUrl_projectId_iid: { instanceUrl, projectId, iid } },
    });
    if (!row?.manualMergeReviewJson) return null;
    const review = JSON.parse(row.manualMergeReviewJson) as BulkMergeReview;
    return review.itemId === itemId
      ? { state: row.state, lastError: row.lastError }
      : null;
  }

  private async followUps(row: GitLabMergeOperation) {
    const prisma = await getPrismaClient();
    if (!row.mergeConfirmedAt || row.state === "COMPLETED") return;
    try {
      const confirmed = await this.gitlab.mergeRequestState(
        row.projectId,
        row.iid,
      );
      if (
        confirmed.state !== "MERGED" ||
        !this.matchesReviewedSource(row, confirmed)
      ) {
        throw new Error(
          "GitLab merged a different source project, branch or commit. The selected follow-ups require manual review.",
        );
      }
      if (row.baseBranchUpdatesJson) {
        const context = await this.context(confirmed);
        if (!context.sourceOrigin)
          throw new Error(
            "The merged source repository is unavailable for base updates",
          );
        await completeBaseBranchUpdates(
          { provider: "GITLAB", id: row.id },
          { origin: context.sourceOrigin, branch: confirmed.sourceBranch },
          this.worktrees,
        );
      }
      if (row.postMergeSwitchJson) {
        const project = await this.gitlab.mergeProject(row.projectId, true);
        const savedPolicy = JSON.parse(row.postMergeSwitchJson) as {
          gitlabFastForwardSourceShaAllowed?: boolean;
        };
        const mergeCommitSha =
          confirmed.mergeCommitSha ??
          confirmed.squashCommitSha ??
          (savedPolicy.gitlabFastForwardSourceShaAllowed === true &&
          project.merge_method === "ff" &&
          project.automatic_rebase_enabled === false &&
          !row.squash &&
          !confirmed.squashOnMerge
            ? confirmed.sha
            : null);
        const completed = await advancePostMergeSwitch(
          row.postMergeSwitchJson,
          {
            origin: normalizeGitOrigin(project.web_url).canonicalOrigin,
            branch: confirmed.targetBranch,
            sourceBranch: confirmed.sourceBranch,
            sourceSha: confirmed.sha,
            mergeCommitSha,
          },
          this.worktrees,
          this.agents,
          async (postMergeSwitchJson) => {
            row = await prisma.gitLabMergeOperation.update({
              where: { id: row.id },
              data: { postMergeSwitchJson },
            });
          },
        );
        if (!completed) return;
      }
      if (row.moveTicketToDone && row.ticketKey && !row.ticketMovedAt) {
        const ticketMovedAt = await completeMergeTicketFollowUp(this.jira, row);
        row = await prisma.gitLabMergeOperation.update({
          where: { id: row.id },
          data: { ticketMovedAt, lastError: null },
        });
      }
      if (row.deleteWorktree && !row.worktreeDeletedAt) {
        if (!row.worktreeId)
          throw new Error("The linked worktree is unavailable.");
        const worktreeId = row.worktreeId;
        if (!row.deleteJobId && row.deleteRequestId) {
          const existing = await prisma.agentJob.findFirst({
            where: {
              idempotencyKey: `worktree:delete:${row.deleteRequestId}:${row.worktreeId}`,
            },
            select: { id: true },
          });
          if (existing)
            row = await prisma.gitLabMergeOperation.update({
              where: { id: row.id },
              data: { deleteJobId: existing.id },
            });
        }
        if (!row.deleteJobId) {
          const [worktree, remote] = await Promise.all([
            prisma.worktree.findUnique({
              where: { id: worktreeId },
              include: { codebase: { include: { repository: true } } },
            }),
            this.gitlab.mergeRequestState(row.projectId, row.iid),
          ]);
          if (!worktree || worktree.primary || worktree.missingAt)
            throw new Error("The linked non-primary worktree is unavailable.");
          if (
            remote.state !== "MERGED" ||
            remote.sha !== row.sha ||
            remote.sourceProjectId !== row.sourceProjectId ||
            remote.sourceBranch !== row.branch ||
            !row.sourceOrigin ||
            worktree.codebase.repository.canonicalOrigin !== row.sourceOrigin ||
            worktree.branch !== row.branch ||
            worktree.headSha !== row.sha
          )
            throw new Error(
              "The worktree no longer matches the merged source project, branch and commit.",
            );
          const requestId =
            row.deleteRequestId ?? `gitlab-merge-${row.id}-${randomUUID()}`;
          if (!row.deleteRequestId)
            row = await prisma.gitLabMergeOperation.update({
              where: { id: row.id },
              data: { deleteRequestId: requestId },
            });
          const job = await this.worktrees.deleteWorktree({
            worktreeId: worktree.id,
            deleteRemoteBranch: false,
            requireClean: true,
            expectedBranch: row.branch,
            expectedHeadSha: row.sha,
            requestId,
          });
          row = await prisma.gitLabMergeOperation.update({
            where: { id: row.id },
            data: { deleteJobId: job.id, lastError: null },
          });
        }
        const job = await this.agents.getJob(row.deleteJobId!);
        if (!job || !TERMINAL_JOBS.has(job.status)) return;
        if (job.status !== "SUCCEEDED")
          throw new Error(job.error || "Worktree cleanup failed.");
        row = await prisma.gitLabMergeOperation.update({
          where: { id: row.id },
          data: { worktreeDeletedAt: new Date() },
        });
      }
      await prisma.gitLabMergeOperation.update({
        where: { id: row.id },
        data: { state: "COMPLETED", lastError: null },
      });
    } catch (error) {
      if (isCodebaseBusyError(error)) return;
      await prisma.gitLabMergeOperation.update({
        where: { id: row.id },
        data: {
          state: "ACTION_REQUIRED",
          lastError: error instanceof Error ? error.message : String(error),
        },
      });
    } finally {
      this.changed(row);
    }
  }

  /** Disarm old provider-owned auto merges before admitting a local build. */
  async adoptNativeAutoMergeForWorktree(worktreeId: string): Promise<void> {
    const prisma = await getPrismaClient();
    const worktree = await prisma.worktree.findUnique({
      where: { id: worktreeId },
      include: {
        gitLabMergeRequest: true,
        codebase: { include: { repository: true } },
      },
    });
    if (!worktree?.branch) return;
    await recoverMergeReservations(
      worktree.codebase.repository.canonicalOrigin,
      worktree.branch,
      async (recovery?: {
        provider?: string;
        projectId?: string;
        iid?: number;
      }) => {
        if (
          recovery?.provider !== "GITLAB" ||
          !recovery.projectId ||
          !recovery.iid
        )
          return false;
        const remote = await this.gitlab.mergeRequestState(
          recovery.projectId,
          recovery.iid,
        );
        return remote.state !== "OPENED";
      },
    );
    const rows = await prisma.gitLabMergeOperation.findMany({
      where: {
        sourceOrigin: worktree.codebase.repository.canonicalOrigin,
        branch: worktree.branch,
        autoMerge: true,
        mergeConfirmedAt: null,
        state: { in: ACTIVE_STATES },
      },
    });
    for (const candidate of rows)
      await this.locked(
        `${candidate.instanceUrl}:${candidate.projectId}:${candidate.iid}`,
        async () => {
          const row = await prisma.gitLabMergeOperation.findUnique({
            where: { id: candidate.id },
          });
          if (
            !row?.autoMerge ||
            row.mergeConfirmedAt ||
            !ACTIVE_STATES.includes(row.state)
          )
            return;
          let remote = await this.gitlab.mergeRequestState(
            row.projectId,
            row.iid,
          );
          await recoverMergeReservations(
            worktree.codebase.repository.canonicalOrigin,
            worktree.branch!,
            async (recovery?: {
              provider?: string;
              projectId?: string;
              iid?: number;
            }) =>
              recovery?.provider === "GITLAB" &&
              recovery.projectId === row.projectId &&
              recovery.iid === row.iid &&
              remote.state !== "OPENED",
          );
          if (remote.state === "OPENED" && remote.mergeWhenPipelineSucceeds) {
            await this.gitlab.cancelAutoMergeDirect(row.projectId, row.iid);
            remote = await this.gitlab.mergeRequestState(
              row.projectId,
              row.iid,
            );
            if (remote.mergeWhenPipelineSucceeds)
              throw new Error(
                "Native Auto Merge is still enabled for this worktree.",
              );
          }
          if (remote.state === "MERGED") {
            if (row.autoSync)
              await cancelMergeSync(
                row.syncStateJson,
                this.agents,
                this.workflows,
              );
            await this.observe(row, remote);
          } else if (!row.autoSync) {
            await prisma.gitLabMergeOperation.update({
              where: { id: row.id },
              data: {
                state: "WAITING_REQUIREMENTS",
                lastError: null,
                ...(!row.worktreeId
                  ? { worktreeId: worktree.id, worktreeFolder: worktree.folder }
                  : {}),
              },
            });
          }
        },
      );
    const linked = worktree.gitLabMergeRequest;
    if (
      linked &&
      !rows.some(
        (row) => row.projectId === linked.projectId && row.iid === linked.iid,
      )
    ) {
      const remote = await this.gitlab.mergeRequestState(
        linked.projectId,
        linked.iid,
      );
      await recoverMergeReservations(
        worktree.codebase.repository.canonicalOrigin,
        worktree.branch,
        async (recovery?: {
          provider?: string;
          projectId?: string;
          iid?: number;
        }) =>
          recovery?.provider === "GITLAB" &&
          recovery.projectId === linked.projectId &&
          recovery.iid === linked.iid &&
          remote.state !== "OPENED",
      );
      if (remote.state === "OPENED" && remote.mergeWhenPipelineSucceeds)
        throw new Error(
          "Disable the provider's native Auto Merge before building this worktree.",
        );
    }
  }

  async cancel(projectId: string, iid: number): Promise<GitLabMergeResult> {
    const instanceUrl = await this.instance();
    return this.locked(`${instanceUrl}:${projectId}:${iid}`, async () => {
      let row = await this.record(projectId, iid);
      if (row?.autoSync && !row.mergeConfirmedAt) {
        await cancelMergeSync(row.syncStateJson, this.agents, this.workflows);
      }
      let failure: unknown;
      try {
        await this.gitlab.cancelAutoMergeDirect(projectId, iid);
      } catch (error) {
        failure = error;
      }
      const mr = await this.gitlab.mergeRequestState(projectId, iid);
      if (mr.state === "MERGED" && row) {
        row = await this.observe(row, mr);
        await this.followUps(row);
      } else if (mr.mergeWhenPipelineSucceeds)
        throw failure ?? new Error("GitLab auto-merge is still enabled.");
      else if (row)
        await (
          await getPrismaClient()
        ).gitLabMergeOperation.update({
          where: { id: row.id },
          data: { state: "CANCELED", lastError: null },
        });
      if (row) this.changed(row);
      return this.result(projectId, iid);
    });
  }

  async retryFollowUps(
    projectId: string,
    iid: number,
  ): Promise<GitLabMergeResult> {
    const instanceUrl = await this.instance();
    return this.locked(`${instanceUrl}:${projectId}:${iid}`, async () => {
      let row = await this.record(projectId, iid);
      if (!row?.mergeConfirmedAt)
        throw new Error(
          "Follow-ups can only be retried after a confirmed merge.",
        );
      const prisma = await getPrismaClient();
      const job = row.deleteJobId
        ? await this.agents.getJob(row.deleteJobId)
        : null;
      const postMergeSwitchJson = await retryPostMergeSwitch(
        row.postMergeSwitchJson ?? null,
        this.agents,
      );
      row = await prisma.gitLabMergeOperation.update({
        where: { id: row.id },
        data: {
          state: "POST_MERGE",
          lastError: null,
          postMergeSwitchJson,
          ...(job && TERMINAL_JOBS.has(job.status) && job.status !== "SUCCEEDED"
            ? { deleteJobId: null, deleteRequestId: null }
            : {}),
        },
      });
      await this.followUps(row);
      this.wake();
      return this.result(projectId, iid);
    });
  }

  async reconcile() {
    if (this.running) {
      this.rerun = true;
      return;
    }
    this.running = true;
    try {
      const prisma = await getPrismaClient();
      const rows = await prisma.gitLabMergeOperation.findMany({
        where: {
          OR: [
            { state: { in: ACTIVE_STATES } },
            {
              state: "ACTION_REQUIRED",
              lastError: LEGACY_CODEBASE_BUSY_MESSAGE,
              mergeConfirmedAt: { not: null },
            },
          ],
        },
      });
      if (!rows.length) return;
      const instanceUrl = await this.instance().catch(() => null);
      for (const row of rows)
        await this.locked(
          `${row.instanceUrl}:${row.projectId}:${row.iid}`,
          async () => {
            // Reload after acquiring the lock: a user action may have completed while we waited.
            const saved = await prisma.gitLabMergeOperation.findUnique({
              where: { id: row.id },
            });
            if (!saved) return;
            let current = saved;
            const recoverBusy =
              current.state === "ACTION_REQUIRED" &&
              current.lastError === LEGACY_CODEBASE_BUSY_MESSAGE &&
              Boolean(current.mergeConfirmedAt);
            if (!ACTIVE_STATES.includes(current.state) && !recoverBusy) return;
            try {
              if (current.instanceUrl !== instanceUrl) {
                if (current.autoSync && !current.mergeConfirmedAt)
                  await cancelMergeSync(
                    current.syncStateJson,
                    this.agents,
                    this.workflows,
                  );
                await prisma.gitLabMergeOperation.update({
                  where: { id: row.id },
                  data: {
                    state: "ACTION_REQUIRED",
                    lastError:
                      "The configured GitLab instance or credentials changed.",
                  },
                });
                return;
              }
              if (
                current.autoMerge &&
                current.worktreeId &&
                !current.mergeConfirmedAt
              ) {
                const worktree = await prisma.worktree.findUnique({
                  where: { id: current.worktreeId },
                  include: { codebase: { include: { repository: true } } },
                });
                if (worktree && isDefaultWorktreeBranch(worktree)) {
                  if (current.autoSync)
                    await cancelMergeSync(
                      current.syncStateJson,
                      this.agents,
                      this.workflows,
                    );
                  const remote = await this.gitlab.mergeRequestState(
                    current.projectId,
                    current.iid,
                  );
                  if (remote.state === "MERGED") {
                    const observed = await this.observe(current, remote);
                    await this.followUps(observed);
                  } else {
                    if (remote.mergeWhenPipelineSucceeds)
                      await this.gitlab.cancelAutoMergeDirect(
                        current.projectId,
                        current.iid,
                      );
                    const canceled = await prisma.gitLabMergeOperation.update({
                      where: { id: current.id },
                      data: {
                        state: "CANCELED",
                        autoMerge: false,
                        autoSync: false,
                        syncStateJson: null,
                        lastError: null,
                      },
                    });
                    this.changed(canceled);
                  }
                  return;
                }
              }
              if (recoverBusy) {
                const confirmed = await this.gitlab.mergeRequestState(
                  current.projectId,
                  current.iid,
                );
                if (
                  confirmed.state !== "MERGED" ||
                  !this.matchesReviewedSource(current, confirmed)
                )
                  return;
                current = await prisma.gitLabMergeOperation.update({
                  where: { id: current.id },
                  data: { state: "POST_MERGE", lastError: null },
                });
              }
              if (
                !current.autoSync &&
                current.autoMerge &&
                current.worktreeId &&
                !current.mergeConfirmedAt
              ) {
                let readiness = await this.gitlab.mergeReadiness(
                  current.projectId,
                  current.iid,
                );
                let remote = readiness.mr;
                if (
                  remote.sourceProjectId !== current.sourceProjectId ||
                  remote.sourceBranch !== current.branch
                )
                  throw new Error(
                    "The merge request source no longer matches the reviewed branch.",
                  );
                if (remote.state === "MERGED") {
                  const observed = await this.observe(current, remote);
                  if (observed.mergeConfirmedAt) await this.followUps(observed);
                  return;
                }
                if (remote.state !== "OPENED")
                  throw new Error("The merge request closed without merging.");
                if (remote.mergeWhenPipelineSucceeds) {
                  await this.gitlab.cancelAutoMergeDirect(
                    current.projectId,
                    current.iid,
                  );
                  readiness = await this.gitlab.mergeReadiness(
                    current.projectId,
                    current.iid,
                  );
                  remote = readiness.mr;
                  if (remote.mergeWhenPipelineSucceeds)
                    throw new Error(
                      "Native Auto Merge is still enabled for this worktree.",
                    );
                  if (remote.state === "MERGED") {
                    const observed = await this.observe(current, remote);
                    if (observed.mergeConfirmedAt)
                      await this.followUps(observed);
                    return;
                  }
                }
                const blocker =
                  gitLabMergeBlocker(remote, readiness.canMerge) ??
                  (current.sourceOrigin
                    ? await mergeReservationBlockedReason(
                        current.sourceOrigin,
                        current.branch,
                      )
                    : "The source repository is unavailable.");
                if (blocker) {
                  await prisma.gitLabMergeOperation.update({
                    where: { id: current.id },
                    data: { state: "WAITING_REQUIREMENTS", lastError: blocker },
                  });
                  return;
                }
                current = await prisma.gitLabMergeOperation.update({
                  where: { id: current.id },
                  data: { state: "MERGING", sha: remote.sha, lastError: null },
                });
                const merged = await this.gitlab.mergeMergeRequestDirect({
                  projectId: current.projectId,
                  iid: current.iid,
                  autoMerge: false,
                  sha: remote.sha,
                  squash: current.squash,
                  removeSourceBranch: current.removeSourceBranch,
                  mergeCommitMessage: current.mergeCommitMessage,
                  squashCommitMessage: current.squashCommitMessage,
                });
                const observed = await this.observe(current, merged);
                if (observed.mergeConfirmedAt) await this.followUps(observed);
                return;
              }
              if (current.autoSync && !current.mergeConfirmedAt) {
                const merged = await advanceMergeSync({
                  ...current,
                  worktreeId: current.worktreeId!,
                  worktrees: this.worktrees,
                  agents: this.agents,
                  workflows: this.workflows,
                  readiness: () =>
                    this.gitlab.managedMergeReadiness(
                      current.projectId,
                      current.iid,
                    ),
                  save: ({
                    acceptedHeadSha,
                    expectedSyncStateJson,
                    expectedState,
                    ...data
                  }) =>
                    prisma.gitLabMergeOperation.update({
                      where: {
                        id: current.id,
                        ...(expectedState
                          ? {
                              state: expectedState,
                              syncStateJson: expectedSyncStateJson,
                            }
                          : {}),
                      },
                      data: {
                        ...data,
                        ...(acceptedHeadSha ? { sha: acceptedHeadSha } : {}),
                        ...(acceptedHeadSha
                          ? {
                              postMergeSwitchJson: updatePostMergeSwitchSource(
                                current.postMergeSwitchJson ?? null,
                                acceptedHeadSha,
                              ),
                            }
                          : {}),
                      },
                    }),
                  merge: async (sha, targetSha) => {
                    const ready = await this.gitlab.managedMergeReadiness(
                      current.projectId,
                      current.iid,
                    );
                    if (
                      ready.headSha !== sha ||
                      ready.targetSha !== targetSha ||
                      !ready.ciPassed ||
                      !ready.canMerge ||
                      ready.nativeAutoMerge
                    )
                      throw new MergeSyncNotSubmittedError(
                        "The reviewed source, target or CI changed before merging.",
                      );
                    return this.gitlab.mergeMergeRequestDirect({
                      projectId: current.projectId,
                      iid: current.iid,
                      autoMerge: false,
                      sha,
                      squash: current.squash,
                      removeSourceBranch: current.removeSourceBranch,
                      mergeCommitMessage: current.mergeCommitMessage,
                      squashCommitMessage: current.squashCommitMessage,
                    });
                  },
                });
                if (merged) {
                  const saved =
                    await prisma.gitLabMergeOperation.findUniqueOrThrow({
                      where: { id: current.id },
                    });
                  const observed = await this.observe(
                    saved,
                    await this.gitlab.mergeRequestState(
                      current.projectId,
                      current.iid,
                    ),
                  );
                  if (observed.mergeConfirmedAt) await this.followUps(observed);
                }
                return;
              }
              const updated = await this.observe(
                current,
                await this.gitlab.mergeRequestState(row.projectId, row.iid),
              );
              if (updated.mergeConfirmedAt) await this.followUps(updated);
            } catch (error) {
              if (
                isCodebaseBusyError(error) ||
                (!current.autoSync &&
                  current.autoMerge &&
                  !current.mergeConfirmedAt &&
                  isTransientMergeError(error))
              ) {
                await prisma.gitLabMergeOperation.update({
                  where: { id: current.id },
                  data: {
                    state: "WAITING_REQUIREMENTS",
                    lastError:
                      error instanceof Error ? error.message : String(error),
                  },
                });
                return;
              }
              if (
                current.state === "ACTION_REQUIRED" &&
                current.lastError === LEGACY_CODEBASE_BUSY_MESSAGE &&
                isTransientMergeError(error)
              )
                return;
              await prisma.gitLabMergeOperation.update({
                where: { id: row.id },
                data: {
                  lastError:
                    error instanceof Error ? error.message : String(error),
                },
              });
            } finally {
              this.changed(current);
            }
          },
        );
    } catch (error) {
      console.error(
        "GitLab merge reconciliation failed",
        error instanceof Error ? error.message : "Unknown error",
      );
    } finally {
      this.running = false;
      if (this.timer) clearTimeout(this.timer);
      this.timer = setTimeout(
        () => void this.reconcile(),
        this.rerun ? 0 : 60_000,
      );
      this.timer.unref();
      this.rerun = false;
    }
  }
}
