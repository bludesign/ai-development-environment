import "server-only";

import { createHash } from "node:crypto";
import { getPrismaClient } from "@/data/prisma-client";
import {
  failingGitHubPipelines,
  failingGitLabPipelines,
} from "@/lib/worktree-failing-pipelines";
import {
  agentEventBus,
  ACTION_CENTER_CHANGED_TOPIC,
  INTEGRATION_CONFIGURATION_CHANGED_TOPIC,
  GITHUB_PIPELINE_STATUS_CHANGED_TOPIC,
  GITHUB_PULL_REQUEST_OBSERVED_TOPIC,
  GITHUB_REQUEST_CHANGED_TOPIC,
} from "@/services/agent-control";
import type { GitHubService } from "@/services/github";
import type {
  GitHubPipelineStatusChangeView,
  GitHubPipelineStatusSnapshotView,
  GitHubPullRequestObservation,
} from "@/services/github/types";
import type { GitLabService } from "@/services/gitlab";
import { GITLAB_PIPELINE_STATUS_CHANGED_TOPIC } from "@/services/gitlab/gitlab.service";
import { gitLabMergeBlocker } from "@/services/gitlab/gitlab-merge.service";
import { mapIntegrationRequests } from "@/services/integration-request";
import type { PollingService } from "@/services/polling";
import type { NotificationsService } from "@/services/notifications";
import type { WorktreesService } from "@/services/worktrees";
import type { FailingPipeline } from "@/services/worktrees/pipeline-repair";

import {
  FAILED_REQUEST_PIPELINE_STATUSES,
  requestStatusBlocker,
} from "./request-pipeline-status";

export function actionCenterRequestId(
  provider: string,
  accountKey: string,
  id: string,
) {
  const account = createHash("sha256")
    .update(accountKey)
    .digest("hex")
    .slice(0, 16);
  return `${provider}:${account}:${id}`;
}

export type ActionCenterRequestView = {
  /** The repository that owns the branch, including for cross-repository requests. */
  sourceOrigin?: string | null;
  sourceProjectId?: string | null;
  codebaseRepositoryId?: string | null;
  /** False when a later GitHub detail read has superseded the discovery head. */
  headMatches?: boolean;
  failingPipelines?: FailingPipeline[];
  behindCount?: number | null;
  needsRebase?: boolean;
  provider: "GITHUB" | "GITLAB";
  repositoryId: string;
  repositoryName: string;
  number: number;
  branch: string;
  headSha: string;
  url: string;
  draft: boolean;
  pipelineStatus: string;
  pipelineUrl: string | null;
  approvalStatus: string;
  isMine: boolean;
  requiresMyApproval: boolean;
  canMerge: boolean;
  mergeBlockedReason: string | null;
};

/** Keep a green action conservative when provider summaries disagree. */
export function actionCenterMergeReady(
  canMerge: boolean,
  pipeline: string,
  approval: string,
  draft = false,
): boolean {
  return canMerge && !draft && !requestStatusBlocker(pipeline, approval);
}

export function requestReason(request: ActionCenterRequestView) {
  if (
    FAILED_REQUEST_PIPELINE_STATUSES.includes(
      request.pipelineStatus.toUpperCase(),
    )
  )
    return "FAILED";
  // A requested reviewer can coexist with optional repository approval.
  if (
    request.canMerge &&
    ["NONE", "NOT_REQUIRED"].includes(request.approvalStatus.toUpperCase())
  )
    return "READY_TO_MERGE";
  if (request.requiresMyApproval) return "REVIEW_REQUIRED";
  return request.canMerge ? "READY_TO_MERGE" : "ACTIVE";
}

type Candidate = {
  headFetchedAt?: number;
  stateFetchedAt?: number;
  reviewRequested?: boolean;
  reviewed?: boolean;
  viewerReviewState?: string | null;
  pipelineRevision?: number;
  approvalRevision?: number;
  lastKnownApprovalStatus?: string;
  providerCanMerge?: boolean;
  id: string;
  label: string;
  createdAt: string;
  updatedAt: string;
  worktreeId: string | null;
  request: ActionCenterRequestView;
};

// GitHub's PR timestamp orders pushes. Cache hits retain their original fetch
// time, which breaks ties when two updates fall in the same second.
type GitHubHead = { updatedAt?: string; headFetchedAt?: number };
function compareHeads(a: GitHubHead, b: GitHubHead) {
  const delta =
    a.updatedAt && b.updatedAt
      ? Date.parse(a.updatedAt) - Date.parse(b.updatedAt)
      : 0;
  return delta || (a.headFetchedAt ?? 0) - (b.headFetchedAt ?? 0);
}

function viewerReviewState(state: {
  viewerHasApproved: boolean;
  viewerReviewState: string | null;
}) {
  return state.viewerHasApproved
    ? "APPROVED"
    : (state.viewerReviewState ?? null);
}

function applySnapshot(
  candidate: Candidate,
  snapshot: GitHubPipelineStatusSnapshotView,
) {
  candidate.pipelineRevision = snapshot.revision;
  candidate.request.pipelineStatus = snapshot.pipelineStatus;
  candidate.request.pipelineUrl = snapshot.pipelines[0]?.url ?? null;
  candidate.request.failingPipelines = failingGitHubPipelines(snapshot);
}

function withGitHubSnapshot(
  current: Candidate,
  snapshot: GitHubPipelineStatusSnapshotView,
  observation?: GitHubPullRequestObservation,
): Candidate | null {
  const request = current.request;
  if (request.repositoryId !== snapshot.repositoryGithubId) return null;
  const next = { ...current, request: { ...request } };
  const head = observation && {
    updatedAt: observation.updatedAt ?? current.updatedAt,
    headFetchedAt: observation.fetchedAt,
  };
  // A force-push can return to the same SHA without changing its CI revision.
  // Remember that confirmation before considering any delayed head changes.
  const newerHead = head && compareHeads(head, current) > 0;
  if (newerHead) {
    next.updatedAt = head.updatedAt;
    next.headFetchedAt = head.headFetchedAt;
    next.request.draft = observation.isDraft;
  }
  if (request.headSha !== snapshot.headSha) {
    // A workflow event alone cannot associate a different commit with this PR.
    if (!observation || !newerHead) return null;
    next.stateFetchedAt = observation.fetchedAt;
    next.providerCanMerge = false;
    next.request = {
      ...request,
      headSha: snapshot.headSha,
      headMatches: true,
      draft: observation.isDraft,
      approvalStatus: observation.reviewDecision,
      behindCount: null,
      needsRebase: false,
      mergeBlockedReason:
        "Merge readiness has not been confirmed for this commit.",
    };
  } else {
    if (
      request.headMatches === false ||
      (current.pipelineRevision === snapshot.revision &&
        request.pipelineStatus === snapshot.pipelineStatus)
    )
      return newerHead ? next : null;
    next.providerCanMerge ??= request.canMerge;
  }
  applySnapshot(next, snapshot);
  return next;
}

// Discovery, review lookups and CI updates finish independently. Reconcile
// each against the row in the write transaction, before indexing readiness.
function reconcileGitHubScan(
  current: Candidate,
  incoming: Candidate,
): Candidate | null {
  const request = incoming.request;
  const previous = current.request;
  if (previous.headSha !== request.headSha) {
    return compareHeads(incoming, current) < 0 ? null : incoming;
  }
  if (compareHeads(incoming, current) < 0) {
    incoming.headFetchedAt = current.headFetchedAt;
    incoming.updatedAt = current.updatedAt;
    request.draft = previous.draft;
  }
  if ((incoming.stateFetchedAt ?? 0) < (current.stateFetchedAt ?? 0)) {
    incoming.stateFetchedAt = current.stateFetchedAt;
    incoming.providerCanMerge = current.providerCanMerge;
    incoming.viewerReviewState = current.viewerReviewState;
    request.headMatches = previous.headMatches;
    request.approvalStatus = previous.approvalStatus;
    request.mergeBlockedReason = previous.mergeBlockedReason;
    request.behindCount = previous.behindCount;
    request.needsRebase = previous.needsRebase;
  }
  return incoming;
}

type RequestProvider = "GITHUB" | "GITLAB";
export type VerifiedWorktree = Awaited<
  ReturnType<WorktreesService["verifyWorktreesWithoutRequest"]>
>[number];
type GitHubRequestChange = {
  repositoryName: string;
  number: number | null;
  action: string | null;
  event: string;
  updatedAt: string | null;
};

export const ACTION_CENTER_DEFAULTS = {
  hideUnapprovedRequestsInSidebar: true,
  hideRunningPipelineRequestsInSidebar: true,
  maximumRequestAgeDays: 30,
  showMyRequestsInSidebar: true,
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
};

export function actionCenterRequestCutoff(maximumRequestAgeDays: number) {
  return maximumRequestAgeDays
    ? new Date(Date.now() - maximumRequestAgeDays * 86_400_000)
    : null;
}

export async function actionCenterSettings() {
  const prisma = await getPrismaClient();
  return (
    (await prisma.actionCenterSettings.findUnique({
      where: { id: "default" },
    })) ?? ACTION_CENTER_DEFAULTS
  );
}

/** A local projection keeps provider I/O out of the paginated Action Center read. */
export class ActionCenterRequests {
  private running: Promise<boolean> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private warnings: string[] = [];
  private readonly requested = new Set<RequestProvider>();
  private scheduledProviders: RequestProvider[] | null = null;
  private started = false;
  private readonly accountKeys = new Map<RequestProvider, string | null>();
  // A missing stored association alone doesn't distinguish an empty lookup
  // from an unconfigured provider. Trust only this connection's latest scan.
  private readonly verifiedWorktrees = new Map<
    RequestProvider,
    VerifiedWorktree[]
  >();
  private readonly closedGitHubRequests = new Map<string, number>();
  private readonly reviewChanges = new Map<string, GitHubRequestChange>();
  private reviewTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly accountGenerations: Record<RequestProvider, number> = {
    GITHUB: 0,
    GITLAB: 0,
  };

  constructor(
    private readonly github: GitHubService,
    private readonly gitlab: GitLabService,
    private readonly polling: PollingService,
    private readonly notifications?: NotificationsService,
    private readonly worktrees?: Pick<
      WorktreesService,
      "verifyWorktreesWithoutRequest"
    >,
  ) {}

  worktreesWithoutRequest() {
    return [...this.verifiedWorktrees.values()].flat();
  }

  getWarnings() {
    return this.warnings;
  }

  /** Undefined until this account's request projection has been reconciled. */
  currentAccountKey(provider: RequestProvider): string | null | undefined {
    return this.accountKeys.get(provider);
  }

  invalidateAccount(provider: RequestProvider): void {
    if (provider === "GITHUB") this.closedGitHubRequests.clear();
    ++this.accountGenerations[provider];
    this.accountKeys.delete(provider);
    this.verifiedWorktrees.delete(provider);
    if (this.started) {
      if (this.running) this.requested.add(provider);
      else this.schedule(250, [provider]);
    }
  }

  start() {
    this.started = true;
    this.polling.register({
      id: "server:action-center-requests",
      kind: "ACTION_CENTER_REQUESTS",
      runtime: "SERVER",
      enabled: true,
      cadenceSeconds: 60,
      details: {},
    });
    const observations = agentEventBus.iterate<GitHubPullRequestObservation>(
      GITHUB_PULL_REQUEST_OBSERVED_TOPIC,
    );
    void (async () => {
      for await (const observation of observations) {
        void this.applyGitHubObservation(observation).catch(() => undefined);
      }
    })();
    for (const topic of [
      INTEGRATION_CONFIGURATION_CHANGED_TOPIC,
      GITHUB_PIPELINE_STATUS_CHANGED_TOPIC,
      GITLAB_PIPELINE_STATUS_CHANGED_TOPIC,
    ]) {
      const changes = agentEventBus.iterate(topic);
      void (async () => {
        for await (const change of changes) {
          if (topic === GITHUB_PIPELINE_STATUS_CHANGED_TOPIC) {
            void this.applyGitHubPipeline(change).catch(() => undefined);
            continue;
          }
          if (topic === INTEGRATION_CONFIGURATION_CHANGED_TOPIC) {
            const provider = (
              change as { integrationConfigurationChanged?: string }
            ).integrationConfigurationChanged?.toUpperCase();
            for (const candidate of ["GITHUB", "GITLAB"] as const) {
              if (!provider || provider === "ALL" || provider === candidate) {
                // Provider mutations also emit this event. Fence in-flight reads;
                // the sidebar invalidates the key when connection settings change.
                ++this.accountGenerations[candidate];
                this.verifiedWorktrees.delete(candidate);
              }
            }
          }
          // Snapshot observations themselves can emit pipeline updates; polling
          // already includes those observations, so do not recurse into a scan.
          const provider =
            topic === GITLAB_PIPELINE_STATUS_CHANGED_TOPIC
              ? "GITLAB"
              : (
                  change as { integrationConfigurationChanged?: string }
                ).integrationConfigurationChanged?.toUpperCase();
          const providers: RequestProvider[] =
            provider === "GITHUB" || provider === "GITLAB"
              ? [provider]
              : ["GITHUB", "GITLAB"];
          if (!this.running) this.schedule(250, providers);
          else if (topic === INTEGRATION_CONFIGURATION_CHANGED_TOPIC)
            for (const candidate of providers) this.requested.add(candidate);
        }
      })();
    }
    const requests = agentEventBus.iterate<GitHubRequestChange>(
      GITHUB_REQUEST_CHANGED_TOPIC,
    );
    void (async () => {
      for await (const event of requests) {
        if (event.event === "pull_request_review") {
          this.reviewChanges.set(
            `${event.repositoryName.toLowerCase()}:${event.number}`,
            event,
          );
          if (this.reviewTimer) clearTimeout(this.reviewTimer);
          this.reviewTimer = setTimeout(() => {
            this.reviewTimer = null;
            const changes = [...this.reviewChanges.values()];
            this.reviewChanges.clear();
            void (async () => {
              for (const change of changes)
                await this.applyGitHubRequest(change);
            })().catch(() => undefined);
          }, 250);
          this.reviewTimer.unref?.();
          continue;
        }
        await this.applyGitHubRequest(event).catch(() => undefined);
      }
    })();
    this.schedule(0);
  }

  private schedule(
    delay: number,
    providers: RequestProvider[] = ["GITHUB", "GITLAB"],
  ) {
    if (delay < 1_000 && this.scheduledProviders)
      providers = [...new Set([...providers, ...this.scheduledProviders])];
    this.scheduledProviders = delay < 1_000 ? providers : null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.scheduledProviders = null;
      void this.refresh(providers)
        .catch(() => undefined)
        .finally(() => {
          if (!this.timer) this.schedule(60_000);
        });
    }, delay);
    this.timer.unref?.();
    this.polling.schedule(
      "server:action-center-requests",
      new Date(Date.now() + delay),
    );
  }

  refresh(
    providers: RequestProvider[] = ["GITHUB", "GITLAB"],
    force = false,
  ): Promise<boolean> {
    if (this.running) {
      if (force) return this.running.then(() => this.refresh(providers, true));
      for (const provider of providers) this.requested.add(provider);
      return this.running;
    }
    this.running = this.polling
      .run("server:action-center-requests", () => this.scan(providers, force))
      .finally(() => {
        this.running = null;
        if (this.requested.size) {
          const pending = [...this.requested];
          this.requested.clear();
          this.schedule(250, pending);
        }
      });
    return this.running;
  }

  private async applyGitHubObservation(
    observation: GitHubPullRequestObservation,
  ) {
    if (observation.state !== "OPEN") return;
    // An observation may precede an in-flight scan's first insert for this PR.
    // Retry once after that scan, without ever creating an untracked request.
    const scan = this.running;
    const accountKey = this.accountKeys.get("GITHUB");
    const generation = this.accountGenerations.GITHUB;
    const found =
      accountKey &&
      (await this.applyGitHubSnapshot(
        accountKey,
        observation.snapshot,
        observation,
      ));
    if (!found && scan) {
      await scan;
      const login = this.accountKeys.get("GITHUB");
      if (
        login &&
        (!accountKey || login === accountKey) &&
        generation === this.accountGenerations.GITHUB
      )
        await this.applyGitHubSnapshot(
          login,
          observation.snapshot,
          observation,
        );
    }
  }

  private async applyGitHubPipeline(event: unknown): Promise<void> {
    const change = (
      event as { githubPipelineStatusChanged?: GitHubPipelineStatusChangeView }
    ).githubPipelineStatusChanged;
    const accountKey = this.accountKeys.get("GITHUB");
    if (change && accountKey)
      await this.applyGitHubSnapshot(accountKey, change.snapshot);
  }

  private async applyGitHubSnapshot(
    accountKey: string,
    snapshot: GitHubPipelineStatusSnapshotView,
    observation?: GitHubPullRequestObservation,
  ) {
    const generation = this.accountGenerations.GITHUB;
    const valid = () =>
      this.accountKeys.get("GITHUB") === accountKey &&
      generation === this.accountGenerations.GITHUB;
    const ids = observation
      ? [observation.id]
      : await this.gitHubRequestsForSnapshot(accountKey, snapshot);
    const recheck: Candidate[] = [];
    let changed = false;
    let found = false;
    for (const id of ids) {
      let switchedHead = false;
      let wasSuccessful = false;
      const saved = await this.persistCandidate(
        "GITHUB",
        accountKey,
        {
          id,
          update(current) {
            found = true;
            switchedHead = current.request.headSha !== snapshot.headSha;
            wasSuccessful = current.request.pipelineStatus === "SUCCESS";
            return withGitHubSnapshot(current, snapshot, observation);
          },
        },
        valid,
      );
      if (!saved) continue;
      changed = true;
      // Use the reconciled status, since the local snapshot may be newer.
      if (
        switchedHead ||
        (!saved.providerCanMerge &&
          !wasSuccessful &&
          saved.request.pipelineStatus === "SUCCESS")
      )
        recheck.push(saved);
    }
    if (changed)
      agentEventBus.publish(ACTION_CENTER_CHANGED_TOPIC, {
        actionCenterChanged: true,
      });
    if (recheck.length && valid())
      await this.refreshGitHubStates(accountKey, recheck, valid);
    return found;
  }

  private async gitHubRequestsForSnapshot(
    accountKey: string,
    snapshot: GitHubPipelineStatusSnapshotView,
  ) {
    const prisma = await getPrismaClient();
    const rows = await prisma.actionCenterRequest.findMany({
      where: { provider: "GITHUB", accountKey },
      select: { payloadJson: true },
    });
    return rows.flatMap((row) => {
      const { id, request } = JSON.parse(row.payloadJson) as Candidate;
      return request.repositoryId === snapshot.repositoryGithubId &&
        request.headSha === snapshot.headSha
        ? [id]
        : [];
    });
  }

  private async refreshGitHubStates(
    accountKey: string,
    candidates: Candidate[],
    valid: () => boolean,
  ) {
    const states = await this.github.actionCenterRequestStates(
      candidates.map(({ id, request }) => ({
        id,
        headRefOid: request.headSha,
      })),
      accountKey,
      true,
    );
    if (!valid()) return;
    for (const candidate of candidates) {
      const state = states.get(candidate.id)!;
      await this.persistCandidate(
        "GITHUB",
        accountKey,
        {
          id: candidate.id,
          update(current) {
            if (
              current.request.headSha !== candidate.request.headSha ||
              (state.fetchedAt !== undefined &&
                state.fetchedAt < (current.stateFetchedAt ?? 0))
            )
              return null;
            const request = current.request;
            return {
              ...current,
              stateFetchedAt: state.fetchedAt ?? current.stateFetchedAt,
              providerCanMerge: state.canMerge,
              viewerReviewState: viewerReviewState(state),
              reviewRequested:
                current.reviewRequested ?? request.requiresMyApproval,
              reviewed:
                current.reviewed || state.viewerReviewState === "DISMISSED",
              request: {
                ...request,
                headMatches: state.headMatches,
                approvalStatus: state.approvalStatus ?? request.approvalStatus,
                behindCount: state.behindCount ?? null,
                needsRebase: state.needsRebase ?? false,
                mergeBlockedReason: state.mergeBlockedReason,
              },
            };
          },
        },
        valid,
      );
    }
    agentEventBus.publish(ACTION_CENTER_CHANGED_TOPIC, {
      actionCenterChanged: true,
    });
  }

  private async applyGitHubRequest(event: GitHubRequestChange): Promise<void> {
    ++this.accountGenerations.GITHUB;
    const accountKey = this.accountKeys.get("GITHUB");
    const prisma = await getPrismaClient();
    const key = `${event.repositoryName.toLowerCase()}:${event.number}`;
    if (event.action === "closed" && event.number) {
      this.closedGitHubRequests.set(
        key,
        Math.max(
          this.closedGitHubRequests.get(key) ?? 0,
          event.updatedAt ? Date.parse(event.updatedAt) : Date.now(),
        ),
      );
      if (this.closedGitHubRequests.size > 1000)
        this.closedGitHubRequests.delete(
          this.closedGitHubRequests.keys().next().value!,
        );
      if (accountKey) {
        const rows = await prisma.actionCenterRequest.findMany({
          where: { provider: "GITHUB", accountKey },
        });
        for (const row of rows) {
          const { request } = JSON.parse(row.payloadJson) as Candidate;
          if (
            request.repositoryName.toLowerCase() ===
              event.repositoryName.toLowerCase() &&
            request.number === event.number &&
            (!event.updatedAt || row.updatedAt <= new Date(event.updatedAt))
          )
            await prisma.actionCenterRequest.deleteMany({
              where: { id: row.id, accountKey, updatedAt: row.updatedAt },
            });
        }
      }
      agentEventBus.publish(ACTION_CENTER_CHANGED_TOPIC, {
        actionCenterChanged: true,
      });
      return;
    }
    if (event.action === "reopened") {
      const closedAt = this.closedGitHubRequests.get(key);
      if (closedAt && event.updatedAt && Date.parse(event.updatedAt) < closedAt)
        return;
      this.closedGitHubRequests.delete(key);
    }
    // Review state can be refreshed for known requests without account-wide discovery.
    if (accountKey && event.event === "pull_request_review" && event.number) {
      const generation = this.accountGenerations.GITHUB;
      const rows = (
        await prisma.actionCenterRequest.findMany({
          where: { provider: "GITHUB", accountKey },
        })
      ).filter((row) => {
        const { request } = JSON.parse(row.payloadJson) as Candidate;
        return (
          request.repositoryName.toLowerCase() ===
            event.repositoryName.toLowerCase() &&
          request.number === event.number
        );
      });
      if (rows.length) {
        const candidates = rows.map(
          (row) => JSON.parse(row.payloadJson) as Candidate,
        );
        await this.refreshGitHubStates(
          accountKey,
          candidates,
          () => generation === this.accountGenerations.GITHUB,
        );
        return;
      }
    }
    if (this.running) this.requested.add("GITHUB");
    else this.schedule(250, ["GITHUB"]);
  }

  private async reconcile(
    provider: string,
    accountKey: string | null,
    collect: (add: (candidate: Candidate) => void) => Promise<void>,
    valid: () => boolean = () => true,
  ) {
    const prisma = await getPrismaClient();
    // Do not expose a previous account's private requests after a connection changes.
    await prisma.actionCenterRequest.deleteMany({
      where: {
        provider,
        ...(accountKey ? { accountKey: { not: accountKey } } : {}),
      },
    });
    if (!accountKey) return;
    const candidates = new Map<string, Candidate>();
    const add = (candidate: Candidate) => {
      const previous = candidates.get(candidate.id);
      candidate.request.isMine ||= previous?.request.isMine ?? false;
      candidate.request.requiresMyApproval ||=
        previous?.request.requiresMyApproval ?? false;
      candidates.set(candidate.id, candidate);
    };
    let complete = true;
    try {
      await collect(add);
    } catch (error) {
      complete = false;
      this.warnings.push(
        `${provider}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!valid()) return;
    await mapIntegrationRequests([...candidates.values()], (candidate) =>
      this.persistCandidate(provider, accountKey, candidate, valid),
    );
    // A partial scan may update known rows but must never remove unseen requests.
    if (complete) {
      const ids = [...candidates.keys()].map((id) =>
        actionCenterRequestId(provider, accountKey, id),
      );
      await prisma.actionCenterRequest.deleteMany({
        where: { provider, accountKey, id: { notIn: ids } },
      });
    }
  }

  private async persistCandidate(
    provider: string,
    accountKey: string,
    input:
      | Candidate
      | { id: string; update: (current: Candidate) => Candidate | null },
    valid: () => boolean = () => true,
  ): Promise<Candidate | null> {
    const prisma = await getPrismaClient();
    let saved: Candidate | null = null;
    const notification = await prisma.$transaction(async (transaction) => {
      const resourceKind =
        provider === "GITHUB" ? "PULL_REQUEST" : "MERGE_REQUEST";
      const id = actionCenterRequestId(provider, accountKey, input.id);
      const row = await transaction.actionCenterRequest.findUnique({
        where: { id },
      });
      if (!valid()) return null;
      const previous = row ? (JSON.parse(row.payloadJson) as Candidate) : null;
      const candidate =
        "update" in input
          ? previous && input.update(previous)
          : previous && provider === "GITHUB"
            ? reconcileGitHubScan(previous, input)
            : input;
      if (!candidate) return null;
      const request = candidate.request;
      if (provider === "GITHUB") {
        // Search scopes and viewer reviews have independent cache lifetimes.
        // Only legacy rows lack the inputs needed to recompute visibility.
        if (candidate.reviewRequested !== undefined)
          request.requiresMyApproval =
            (candidate.reviewRequested &&
              candidate.viewerReviewState !== "APPROVED") ||
            (candidate.reviewed === true &&
              candidate.viewerReviewState === "DISMISSED");

        // A new head may already have a snapshot. On an existing head a
        // lower revision can mean either a delayed event or a snapshot that
        // was pruned and recreated. Resolve both against the local database.
        const newHead = request.headSha !== previous?.request.headSha;
        const revision = candidate.pipelineRevision ?? -1;
        const previousRevision = previous?.pipelineRevision ?? -1;
        const conflict =
          !newHead &&
          (revision < previousRevision ||
            (revision === previousRevision &&
              revision >= 0 &&
              request.pipelineStatus !== previous?.request.pipelineStatus));
        if (newHead || conflict) {
          const latest = await this.github.pipelineStatus.snapshot(
            {
              repositoryGithubId: request.repositoryId,
              headSha: request.headSha,
            },
            transaction,
          );
          if (latest && (conflict || latest.revision > revision))
            applySnapshot(candidate, latest);
          else if (conflict && previous) {
            candidate.pipelineRevision = previous.pipelineRevision;
            request.pipelineStatus = previous.request.pipelineStatus;
            request.pipelineUrl = previous.request.pipelineUrl;
            request.failingPipelines = previous.request.failingPipelines;
          }
        }
        if (request.headMatches === false) request.failingPipelines = [];
        request.canMerge = actionCenterMergeReady(
          request.headMatches !== false && Boolean(candidate.providerCanMerge),
          request.pipelineStatus,
          request.approvalStatus,
          request.draft,
        );
      }
      const previousApproval =
        previous?.lastKnownApprovalStatus ?? previous?.request.approvalStatus;
      const authoritative = !["UNKNOWN", ""].includes(
        request.approvalStatus.toUpperCase(),
      );
      candidate.lastKnownApprovalStatus = authoritative
        ? request.approvalStatus
        : previousApproval;
      const changed =
        authoritative && previousApproval !== request.approvalStatus;
      candidate.approvalRevision =
        (previous?.approvalRevision ?? 0) + (changed ? 1 : 0);
      const data = {
        provider,
        accountKey,
        resourceKind,
        reason: requestReason(request),
        isMine: request.isMine,
        requiresMyApproval: request.requiresMyApproval,
        payloadJson: JSON.stringify(candidate),
        createdAt: new Date(candidate.createdAt),
        updatedAt: new Date(candidate.updatedAt),
      };
      if (!valid()) return null;
      await transaction.actionCenterRequest.upsert({
        where: { id },
        create: { id, ...data },
        update: data,
      });
      saved = candidate;
      if (
        !this.notifications ||
        !previous ||
        request.approvalStatus !== "APPROVED" ||
        ![
          "REVIEW_REQUIRED",
          "CHANGES_REQUESTED",
          "NOT_APPROVED",
          "PENDING",
          "DISMISSED",
        ].includes(previousApproval ?? "")
      )
        return null;
      return this.notifications.recordInTransaction(transaction, {
        typeKey:
          provider === "GITHUB"
            ? "GITHUB_PULL_REQUEST_APPROVED"
            : "GITLAB_MERGE_REQUEST_APPROVED",
        dedupeKey: `${id}:approved:${candidate.approvalRevision}`,
        title: `${provider === "GITHUB" ? "Pull" : "Merge"} request approved`,
        body: `${request.repositoryName} ${provider === "GITHUB" ? "#" : "!"}${request.number}: ${candidate.label}`,
        href:
          provider === "GITHUB"
            ? `/github/pull-requests/${request.repositoryName.split("/").map(encodeURIComponent).join("/")}/${request.number}`
            : `/gitlab/merge-requests/${encodeURIComponent(request.repositoryId)}/${request.number}`,
        resourceKind,
        resourceId: candidate.id,
        worktreeId: candidate.worktreeId,
      });
    });
    this.notifications?.created(notification);
    return saved;
  }

  private async scan(providers: RequestProvider[], force = false) {
    this.warnings = this.warnings.filter(
      (warning) =>
        !providers.some((provider) => warning.startsWith(`${provider}:`)),
    );
    const settings = await actionCenterSettings();
    if (!settings.showWorktreesWithoutRequestInActionCenter)
      this.verifiedWorktrees.clear();
    const verifyWorktrees = async (
      provider: RequestProvider,
      generation: number,
    ) => {
      if (
        !settings.showWorktreesWithoutRequestInActionCenter ||
        !this.worktrees
      )
        return;
      const isCurrent = () => generation === this.accountGenerations[provider];
      const verified = await this.worktrees.verifyWorktreesWithoutRequest(
        provider,
        force,
        isCurrent,
      );
      if (isCurrent()) this.verifiedWorktrees.set(provider, verified);
    };
    const cutoff =
      actionCenterRequestCutoff(
        settings.maximumRequestAgeDays,
      )?.toISOString() ?? null;
    const outcomes = await Promise.allSettled([
      (async () => {
        if (!providers.includes("GITHUB")) return;
        const generation = this.accountGenerations.GITHUB;
        const login = await this.github.actionCenterIdentity();
        if (generation !== this.accountGenerations.GITHUB) return;
        if (this.accountKeys.get("GITHUB") !== login) {
          this.accountKeys.delete("GITHUB");
          this.verifiedWorktrees.delete("GITHUB");
        }
        await this.reconcile(
          "GITHUB",
          login,
          async (add) => {
            const remoteCutoff = cutoff ? new Date(cutoff) : null;
            remoteCutoff?.setUTCHours(0, 0, 0, 0);
            const discovered = new Map<
              string,
              {
                pr: Awaited<
                  ReturnType<GitHubService["pullRequests"]>
                >["items"][number];
                scopes: Set<string>;
              }
            >();
            let discoveryError: unknown;
            try {
              for (const scope of [
                "MINE",
                "REVIEW_REQUESTED",
                "REVIEWED",
              ] as const) {
                let after: string | null = null;
                do {
                  const page = await this.github.pullRequests(
                    scope === "REVIEWED" ? "REVIEW_REQUESTED" : scope,
                    null,
                    {
                      first: 25,
                      after,
                      state: "OPEN",
                      includePipelineJobs: false,
                      createdAfter: remoteCutoff?.toISOString() ?? null,
                      reviewedByViewer: scope === "REVIEWED",
                      requestSource: "ACTION_CENTER_REQUESTS",
                      force,
                    },
                  );
                  for (const pr of page.items) {
                    if (
                      pr.state !== "OPEN" ||
                      (cutoff && Date.parse(pr.createdAt) < Date.parse(cutoff))
                    )
                      continue;
                    const closedAt = this.closedGitHubRequests.get(
                      `${pr.repositoryNameWithOwner.toLowerCase()}:${pr.number}`,
                    );
                    if (
                      closedAt &&
                      Date.parse(pr.updatedAt ?? pr.createdAt) <= closedAt
                    )
                      continue;
                    const previous = discovered.get(pr.id);
                    if (previous) {
                      previous.scopes.add(scope);
                      if (compareHeads(pr, previous.pr) > 0) previous.pr = pr;
                    } else
                      discovered.set(pr.id, { pr, scopes: new Set([scope]) });
                  }
                  if (page.truncated)
                    throw new Error(
                      "GitHub search limit reached; request discovery is incomplete.",
                    );
                  after = page.hasNextPage ? page.endCursor : null;
                } while (after);
              }
            } catch (error) {
              discoveryError = error;
            }
            // Enrich once per unique request, even when discovery is partial.
            const states = await this.github.actionCenterRequestStates(
              [...discovered.values()].map(({ pr }) => pr),
              login!,
              force,
            );
            for (const { pr, scopes } of discovered.values()) {
              const state = states.get(pr.id)!;
              const request: ActionCenterRequestView = {
                provider: "GITHUB",
                repositoryId: pr.repositoryGithubId,
                repositoryName: pr.repositoryNameWithOwner,
                sourceOrigin: pr.sourceOrigin ?? null,
                number: pr.number,
                branch: pr.headRefName,
                headSha: pr.headRefOid,
                url: pr.url,
                draft: pr.isDraft,
                pipelineStatus: pr.pipelineStatus,
                pipelineUrl: pr.pipelines[0]?.url ?? null,
                headMatches: state.headMatches,
                failingPipelines: failingGitHubPipelines({
                  ...pr,
                  headSha: pr.headRefOid,
                }),
                approvalStatus: state.approvalStatus ?? pr.reviewDecision,
                behindCount: state.behindCount ?? null,
                needsRebase: state.needsRebase ?? false,
                isMine: scopes.has("MINE"),
                requiresMyApproval: false,
                canMerge: false,
                mergeBlockedReason: state.mergeBlockedReason,
              };
              add({
                id: pr.id,
                headFetchedAt: pr.headFetchedAt,
                stateFetchedAt: state.fetchedAt,
                reviewRequested: scopes.has("REVIEW_REQUESTED"),
                reviewed: scopes.has("REVIEWED"),
                viewerReviewState: viewerReviewState(state),
                pipelineRevision: pr.pipelineRevision,
                label: pr.title,
                createdAt: pr.createdAt,
                updatedAt: pr.updatedAt ?? pr.createdAt,
                worktreeId: pr.worktreeId,
                providerCanMerge: state.canMerge,
                request,
              });
            }
            if (discoveryError) throw discoveryError;
          },
          () => generation === this.accountGenerations.GITHUB,
        );
        if (generation === this.accountGenerations.GITHUB) {
          this.accountKeys.set("GITHUB", login);
          if (login) await verifyWorktrees("GITHUB", generation);
        }
      })(),
      (async () => {
        if (!providers.includes("GITLAB")) return;
        const generation = this.accountGenerations.GITLAB;
        const config = await this.gitlab.getSettings();
        if (generation !== this.accountGenerations.GITLAB) return;
        const account =
          config.configured && config.viewer
            ? `${config.baseUrl}:${config.viewer.id}`
            : null;
        if (this.accountKeys.get("GITLAB") !== account) {
          this.accountKeys.delete("GITLAB");
          this.verifiedWorktrees.delete("GITLAB");
        }
        await this.reconcile(
          "GITLAB",
          account,
          async (add) => {
            for (const scope of ["MINE", "REVIEW_REQUESTED"] as const) {
              let pageNumber: number | null = 1;
              do {
                const page = await this.gitlab.mergeRequests({
                  scope,
                  state: "OPENED",
                  page: pageNumber,
                  perPage: 25,
                  createdAfter: cutoff,
                  force,
                  projectScope: "ALL",
                });
                await mapIntegrationRequests(page.items, async (mr) => {
                  if (
                    mr.state !== "OPENED" ||
                    (cutoff && mr.createdAt < cutoff)
                  )
                    return;
                  const [state, approved] = await Promise.all([
                    this.gitlab.mergeReadiness(mr.projectId, mr.iid, force),
                    this.gitlab.actionCenterApproval(
                      mr.projectId,
                      mr.iid,
                      config.viewer!.id,
                      force,
                    ),
                  ]);
                  const blockedReason = gitLabMergeBlocker(
                    state.mr,
                    state.canMerge,
                  );
                  const sameHead = state.mr.sha === mr.sha;
                  const headPipeline = sameHead
                    ? (state.mr.headPipeline ?? mr.headPipeline)
                    : mr.headPipeline;
                  const approvalStatus =
                    sameHead && state.mr.detailedMergeStatus === "not_approved"
                      ? "REVIEW_REQUIRED"
                      : sameHead &&
                          state.mr.detailedMergeStatus === "requested_changes"
                        ? "CHANGES_REQUESTED"
                        : (mr.approvalState ?? "UNKNOWN");
                  const request: ActionCenterRequestView = {
                    provider: "GITLAB",
                    repositoryId: mr.projectId,
                    repositoryName: mr.projectPath ?? mr.projectId,
                    sourceOrigin: mr.sourceOrigin ?? null,
                    sourceProjectId: mr.sourceProjectId ?? null,
                    number: mr.iid,
                    branch: mr.sourceBranch,
                    headSha: mr.sha,
                    url: mr.webUrl,
                    draft: mr.draft,
                    pipelineStatus: headPipeline?.status ?? "NONE",
                    pipelineUrl: headPipeline?.webUrl ?? null,
                    failingPipelines:
                      sameHead && headPipeline?.status === "FAILED"
                        ? failingGitLabPipelines([headPipeline], {
                            branch: mr.sourceBranch,
                            headSha: mr.sha,
                            sourceControlRequest: {
                              provider: "GITLAB",
                              projectId: mr.projectId,
                              number: mr.iid,
                              headRefName: mr.sourceBranch,
                            },
                          })
                        : [],
                    approvalStatus,
                    behindCount: state.mr.behindCount ?? null,
                    needsRebase: state.mr.detailedMergeStatus === "need_rebase",
                    isMine: scope === "MINE",
                    requiresMyApproval:
                      scope === "REVIEW_REQUESTED" && !approved,
                    canMerge: actionCenterMergeReady(
                      blockedReason === null && sameHead,
                      headPipeline?.status ?? "NONE",
                      approvalStatus,
                      mr.draft,
                    ),
                    mergeBlockedReason: blockedReason,
                  };
                  add({
                    id: `${mr.projectId}:${mr.iid}`,
                    label: mr.title,
                    createdAt: mr.createdAt,
                    updatedAt: mr.updatedAt,
                    worktreeId: mr.worktreeId ?? null,
                    request,
                  });
                });
                pageNumber = page.nextPage;
              } while (pageNumber);
            }
          },
          () => generation === this.accountGenerations.GITLAB,
        );
        if (generation === this.accountGenerations.GITLAB) {
          this.accountKeys.set("GITLAB", account);
          if (account) await verifyWorktrees("GITLAB", generation);
        }
      })(),
    ]);
    for (const [index, result] of outcomes.entries())
      if (result.status === "rejected") {
        this.verifiedWorktrees.delete(index === 0 ? "GITHUB" : "GITLAB");
        this.warnings.push(
          `${index === 0 ? "GITHUB" : "GITLAB"}: ${String(result.reason)}`,
        );
      }
    agentEventBus.publish(ACTION_CENTER_CHANGED_TOPIC, {
      actionCenterChanged: true,
    });
    return true;
  }
}
