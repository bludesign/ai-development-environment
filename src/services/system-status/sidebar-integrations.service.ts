import "server-only";

import { getPrismaClient } from "@/data/prisma-client";
import {
  pipelineScope,
  type PipelineScope,
  type PipelineScopeSettings,
} from "@/lib/pipeline-scope";
import {
  ACTION_CENTER_CHANGED_TOPIC,
  ACTION_CENTER_SETTINGS_CHANGED_TOPIC,
  CODEBASE_CHANGED_TOPIC,
  GITHUB_ACTIONS_COUNT_CHANGED_TOPIC,
  GITHUB_PIPELINE_STATUS_CHANGED_TOPIC,
  INTEGRATION_CONFIGURATION_CHANGED_TOPIC,
  SIDEBAR_STATUS_CHANGED_TOPIC,
  WORKTREE_CHANGED_TOPIC,
  agentEventBus,
} from "@/services/agent-control";
import {
  actionCenterRequestCutoff,
  actionCenterSettings,
  type ActionCenterRequests,
} from "@/services/action-center/action-center-requests";
import type { GitHubService } from "@/services/github";
import type { GitLabService } from "@/services/gitlab";
import { GITLAB_PIPELINE_STATUS_CHANGED_TOPIC } from "@/services/gitlab/gitlab.service";
import type { PollingService } from "@/services/polling";

const POLL_ID = "sidebar-integrations";
const POLL_MS = 60_000;
const EVENT_MS = 30_000;
type Provider = "github" | "gitlab";
type Snapshot = {
  key: string | null;
  configured: boolean;
  count: number | null;
  // Keep the last total visible on failure, but never end a Live Activity on a stale zero.
  confirmed: boolean;
  generation: number;
};

function emptySnapshot(): Snapshot {
  return {
    key: null,
    configured: false,
    count: null,
    confirmed: false,
    generation: 0,
  };
}

export type SidebarIntegrationCounts = {
  pullRequests: number | null;
  actions: number | null;
  mergeRequests: number | null;
  pipelines: number | null;
  activeRunsKnown: boolean;
  githubActiveRunsKnown: boolean;
  gitlabActiveRunsKnown: boolean;
};

export const EMPTY_INTEGRATION_COUNTS: SidebarIntegrationCounts = {
  pullRequests: null,
  actions: null,
  mergeRequests: null,
  pipelines: null,
  activeRunsKnown: true,
  githubActiveRunsKnown: true,
  gitlabActiveRunsKnown: true,
};

/** Provider scans run once per server, independently of the number of connected clients. */
export class SidebarIntegrationsService {
  private readonly snapshots: Record<Provider, Snapshot> = {
    github: emptySnapshot(),
    gitlab: emptySnapshot(),
  };
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly streams: AsyncIterableIterator<unknown>[] = [];
  private running: Promise<void> | null = null;
  private active = false;
  private enabled = true;
  private settingsRevision = 0;
  private scope: PipelineScope = "MINE";
  private immediateRefreshPending = false;
  private cachedRead = 0;
  private githubScan: { changed: boolean } | null = null;
  private completeGithubGeneration: number | null = null;
  private readonly pending = new Set<Provider>();
  private readonly refreshDeadlines = new Map<Provider, number>();
  private lastStarted = -Infinity;
  private readonly demandRefreshes = new Map<
    Provider,
    { generation: number; startedAt: number; pending?: Promise<void> }
  >();

  constructor(
    private readonly github: Pick<
      GitHubService,
      "getSettings" | "activeActionsCount" | "cachedActiveActionsCount"
    >,
    private readonly gitlab: Pick<
      GitLabService,
      "getSettings" | "activePipelinesCount"
    >,
    private readonly polling: PollingService,
    private readonly requests: Pick<
      ActionCenterRequests,
      "currentAccountKey" | "invalidateAccount"
    >,
  ) {}

  start(): void {
    if (this.active) return;
    this.active = true;
    this.polling.register({
      id: POLL_ID,
      kind: "SIDEBAR_INTEGRATIONS",
      runtime: "SERVER",
      enabled: true,
      cadenceSeconds: POLL_MS / 1_000,
      details: {},
    });
    this.observe(INTEGRATION_CONFIGURATION_CHANGED_TOPIC, (event) => {
      const changed = (
        event as { integrationConfigurationChanged?: string }
      ).integrationConfigurationChanged?.toLowerCase();
      if (changed && !["all", "github", "gitlab"].includes(changed)) return;
      for (const provider of ["github", "gitlab"] as const) {
        if (changed && changed !== "all" && changed !== provider) continue;
        const snapshot = this.snapshots[provider];
        ++snapshot.generation;
      }
      this.publish();
      this.requestRefresh(
        true,
        changed && changed !== "all"
          ? [changed as Provider]
          : ["github", "gitlab"],
      );
    });
    this.observe(GITLAB_PIPELINE_STATUS_CHANGED_TOPIC, () =>
      this.requestRefresh(false, ["gitlab"]),
    );
    const refreshCheckouts = () => {
      if (this.scope === "RELEVANT") this.requestRefresh();
    };
    this.observe(CODEBASE_CHANGED_TOPIC, refreshCheckouts);
    this.observe(WORKTREE_CHANGED_TOPIC, refreshCheckouts);
    const inventoryChanged = () => {
      if (!this.enabled && !this.demandRefreshes.has("github")) return;
      this.snapshots.github.confirmed = false;
      if (this.githubScan) this.githubScan.changed = true;
      else void this.refreshCachedActions();
    };
    this.observe(GITHUB_ACTIONS_COUNT_CHANGED_TOPIC, inventoryChanged);
    this.observe(GITHUB_PIPELINE_STATUS_CHANGED_TOPIC, inventoryChanged);
    // Reconciliation and age-setting changes affect request totals without scanning CI again.
    this.observe(ACTION_CENTER_CHANGED_TOPIC, () => this.publish());
    this.observe(ACTION_CENTER_SETTINGS_CHANGED_TOPIC, (event) => {
      const { actionCenterSettingsChanged: settings } = event as {
        actionCenterSettingsChanged: PipelineScopeSettings & {
          showIntegrationCountsInSidebar: boolean;
        };
      };
      ++this.settingsRevision;
      const wasEnabled = this.enabled;
      const changed = this.setScope(pipelineScope(settings));
      this.setEnabled(settings.showIntegrationCountsInSidebar);
      if (changed || !wasEnabled) this.requestRefresh(true);
    });
    void this.refresh();
  }

  stop(): void {
    this.active = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.refreshDeadlines.clear();
    this.pending.clear();
    this.immediateRefreshPending = false;
    for (const stream of this.streams.splice(0)) void stream.return?.();
    for (const snapshot of Object.values(this.snapshots)) ++snapshot.generation;
  }

  private observe(topic: string, onEvent: (event: unknown) => void): void {
    const stream = agentEventBus.iterate(topic);
    this.streams.push(stream);
    void (async () => {
      for await (const event of stream) {
        if (!this.active) return;
        onEvent(event);
      }
    })();
  }

  private setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    this.polling.configure(POLL_ID, { enabled });
    if (!enabled) {
      if (this.timer) clearTimeout(this.timer);
      this.timer = undefined;
      this.refreshDeadlines.clear();
      this.pending.clear();
      this.immediateRefreshPending = false;
      for (const snapshot of Object.values(this.snapshots)) {
        ++snapshot.generation;
        snapshot.count = null;
      }
    }
  }

  private setScope(scope: PipelineScope): boolean {
    if (this.scope === scope) return false;
    this.scope = scope;
    this.demandRefreshes.clear();
    // A cached update, an on-demand request or an earlier scan may still be in flight.
    for (const snapshot of Object.values(this.snapshots)) {
      ++snapshot.generation;
      snapshot.count = null;
    }
    return true;
  }

  private schedule(
    delay: number,
    providers: Provider[] = ["github", "gitlab"],
  ): void {
    if (!this.active || !this.enabled) return;
    const deadline = Date.now() + delay;
    for (const provider of providers)
      this.refreshDeadlines.set(
        provider,
        Math.min(this.refreshDeadlines.get(provider) ?? Infinity, deadline),
      );
    const nextDeadline = Math.min(...this.refreshDeadlines.values());
    if (this.timer) clearTimeout(this.timer);
    this.polling.schedule(POLL_ID, new Date(nextDeadline));
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        const dueProviders = [...this.refreshDeadlines]
          .filter(([, refreshAt]) => refreshAt <= Date.now())
          .map(([provider]) => provider);
        void this.refresh(dueProviders);
      },
      Math.max(0, nextDeadline - Date.now()),
    );
    this.timer.unref?.();
  }

  private requestRefresh(
    immediate = false,
    providers: Provider[] = ["github", "gitlab"],
  ): void {
    if (!this.active || !this.enabled) return;
    if (this.running) {
      for (const provider of providers) this.pending.add(provider);
      this.immediateRefreshPending ||= immediate;
      return;
    }
    this.schedule(
      immediate ? 0 : Math.max(0, this.lastStarted + EVENT_MS - Date.now()),
      providers,
    );
  }

  private async configuration(provider: Provider): Promise<Snapshot> {
    const settings =
      provider === "github"
        ? await this.github.getSettings()
        : await this.gitlab.getSettings();
    const configured =
      "configured" in settings ? settings.configured : settings.tokenConfigured;
    const key = JSON.stringify([
      configured,
      settings.updatedAt,
      "baseUrl" in settings ? settings.baseUrl : null,
      "viewer" in settings ? settings.viewer?.id : null,
    ]);
    const snapshot = this.snapshots[provider];
    if (snapshot.key !== key) {
      if (snapshot.key !== null)
        this.requests.invalidateAccount(
          provider === "github" ? "GITHUB" : "GITLAB",
        );
      snapshot.key = key;
      snapshot.configured = configured;
      snapshot.count = null;
      ++snapshot.generation;
    }
    return snapshot;
  }

  private async refreshCachedActions(): Promise<void> {
    const snapshot = this.snapshots.github;
    const generation = snapshot.generation;
    const read = ++this.cachedRead;
    const count = await this.github
      .cachedActiveActionsCount(this.scope)
      .catch(() => null);
    if (
      !this.active ||
      read !== this.cachedRead ||
      (!this.enabled && !this.demandRefreshes.has("github")) ||
      generation !== snapshot.generation
    )
      return;
    if (snapshot.configured) {
      // A local read can resolve missing ownership, but cannot establish
      // that discovery covered every repository after a failed scan.
      snapshot.confirmed =
        count !== null && this.completeGithubGeneration === generation;
      if (count !== null) snapshot.count = count;
    }
    this.publish();
  }

  private async refreshCount(
    provider: Provider,
    snapshot: Snapshot,
  ): Promise<void> {
    const generation = snapshot.generation;
    const scan = provider === "github" ? { changed: false } : null;
    if (scan) {
      ++this.cachedRead;
      this.completeGithubGeneration = null;
      this.githubScan = scan;
    }
    let count: number;
    try {
      count =
        provider === "github"
          ? await this.github.activeActionsCount(this.scope)
          : await this.gitlab.activePipelinesCount(this.scope);
      if (generation !== snapshot.generation) return;
      if (scan) {
        if (this.githubScan !== scan) return;
        this.completeGithubGeneration = generation;
      }
    } finally {
      if (scan && this.githubScan === scan) this.githubScan = null;
    }
    // Reconciliation and webhooks can both write inventory during a scan.
    // Read it once after ownership lookups finish before confirming a zero.
    if (scan?.changed) return this.refreshCachedActions();
    snapshot.count = count;
    snapshot.confirmed = true;
  }

  async refresh(providers: Provider[] = ["github", "gitlab"]): Promise<void> {
    if (!this.active) return;
    if (this.running) {
      return this.running;
    }
    this.lastStarted = Date.now();
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    for (const provider of providers) this.refreshDeadlines.delete(provider);
    this.polling.schedule(POLL_ID, null);
    this.running = this.polling
      .run(POLL_ID, async () => {
        const revision = this.settingsRevision;
        const settings = await actionCenterSettings();
        if (revision === this.settingsRevision) {
          this.setScope(pipelineScope(settings));
          this.setEnabled(settings.showIntegrationCountsInSidebar);
        }
        if (!this.active || !this.enabled) return;
        const scope = this.scope;
        const failures: string[] = [];
        // Each provider bounds its scan to four requests; sequential scans preserve that global limit.
        for (const provider of providers) {
          if (!this.active || !this.enabled || scope !== this.scope) return;
          const previous = this.snapshots[provider].count;
          const wasConfirmed = this.snapshots[provider].confirmed;
          const beforeConfiguration = this.snapshots[provider].generation;
          try {
            const snapshot = await this.configuration(provider);
            if (!this.active || !this.enabled || scope !== this.scope) return;
            if (snapshot.configured)
              await this.refreshCount(provider, snapshot);
            if (!this.active || !this.enabled || scope !== this.scope) return;
          } catch (error) {
            if (scope === this.scope)
              this.snapshots[provider].confirmed = false;
            failures.push(
              `${provider}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
          if (
            previous !== this.snapshots[provider].count ||
            wasConfirmed !== this.snapshots[provider].confirmed ||
            beforeConfiguration !== this.snapshots[provider].generation
          )
            this.publish();
        }
        if (failures.length) throw new Error(failures.join("; "));
      })
      .catch((error) => {
        console.error(
          "Sidebar integration refresh failed:",
          error instanceof Error ? error.message : error,
        );
      })
      .finally(() => {
        this.running = null;
        this.schedule(POLL_MS, providers);
        if (this.pending.size) {
          const nextProviders = [...this.pending];
          this.pending.clear();
          this.schedule(
            this.immediateRefreshPending
              ? 0
              : Math.max(0, this.lastStarted + EVENT_MS - Date.now()),
            nextProviders,
          );
          this.immediateRefreshPending = false;
        }
      });
    return this.running;
  }

  async counts({
    includeHiddenActivity = false,
    selectedActivityProviders = { github: true, gitlab: true },
  }: {
    includeHiddenActivity?: boolean;
    selectedActivityProviders?: { github: boolean; gitlab: boolean };
  } = {}): Promise<SidebarIntegrationCounts> {
    const revision = this.settingsRevision;
    const settings = await actionCenterSettings();
    if (
      revision === this.settingsRevision &&
      this.setScope(pipelineScope(settings))
    )
      this.requestRefresh(true);
    if (!settings.showIntegrationCountsInSidebar && !includeHiddenActivity)
      return EMPTY_INTEGRATION_COUNTS;
    const [githubConfiguration, gitlabConfiguration, prisma] =
      await Promise.all([
        this.configuration("github").catch(() => null),
        this.configuration("gitlab").catch(() => null),
        getPrismaClient(),
      ]);
    const cutoff = actionCenterRequestCutoff(settings.maximumRequestAgeDays);
    const requests = await prisma.actionCenterRequest.groupBy({
      by: ["provider", "accountKey"],
      where: {
        OR: [{ isMine: true }, { requiresMyApproval: true }],
        ...(cutoff ? { createdAt: { gte: cutoff } } : {}),
      },
      _count: { _all: true },
    });
    const total = (provider: "GITHUB" | "GITLAB") => {
      const accountKey = this.requests.currentAccountKey(provider);
      return accountKey
        ? (requests.find(
            (row) => row.provider === provider && row.accountKey === accountKey,
          )?._count._all ?? 0)
        : null;
    };
    const github = githubConfiguration ?? this.snapshots.github;
    const gitlab = gitlabConfiguration ?? this.snapshots.gitlab;
    if (includeHiddenActivity && !settings.showIntegrationCountsInSidebar) {
      // Native consumers can select CI independently of sidebar visibility. Scan on demand,
      // at most once per minute per provider, without enabling the sidebar's poll timer.
      if (githubConfiguration && selectedActivityProviders.github)
        await this.refreshOnDemand("github", github);
      if (gitlabConfiguration && selectedActivityProviders.gitlab)
        await this.refreshOnDemand("gitlab", gitlab);
    }
    const actions = github.configured ? github.count : null;
    const pipelines = gitlab.configured ? gitlab.count : null;
    const githubActiveRunsKnown =
      githubConfiguration !== null &&
      (!github.configured || (github.confirmed && actions !== null));
    const gitlabActiveRunsKnown =
      gitlabConfiguration !== null &&
      (!gitlab.configured || (gitlab.confirmed && pipelines !== null));
    return {
      pullRequests: github.configured ? total("GITHUB") : null,
      actions,
      mergeRequests: gitlab.configured ? total("GITLAB") : null,
      pipelines,
      activeRunsKnown: githubActiveRunsKnown && gitlabActiveRunsKnown,
      githubActiveRunsKnown,
      gitlabActiveRunsKnown,
    };
  }

  private async refreshOnDemand(
    provider: Provider,
    snapshot: Snapshot,
  ): Promise<void> {
    if (!snapshot.configured) return;
    const previous = this.demandRefreshes.get(provider);
    if (previous?.generation === snapshot.generation) {
      if (previous.pending) return previous.pending;
      if (Date.now() - previous.startedAt < POLL_MS) return;
    }
    const generation = snapshot.generation;
    const refresh: {
      generation: number;
      startedAt: number;
      pending?: Promise<void>;
    } = { generation, startedAt: Date.now() };
    refresh.pending = (async () => {
      try {
        await this.refreshCount(provider, snapshot);
      } catch {
        // Preserve this connection's last successful count; an unseen provider remains unknown.
        if (snapshot.generation === generation) snapshot.confirmed = false;
      } finally {
        refresh.pending = undefined;
      }
    })();
    this.demandRefreshes.set(provider, refresh);
    return refresh.pending;
  }

  private publish(): void {
    agentEventBus.publish(SIDEBAR_STATUS_CHANGED_TOPIC, {
      sidebarStatusChanged: true,
    });
  }
}
