import { getPrismaClient } from "@/data/prisma-client";
import { mapIntegrationRequests } from "@/services/integration-request";
import { agentConnectionStatus } from "@/services/tools/builtin-views";
import type { ServerServices } from "@/services/server-services";
import {
  display,
  entityRequest,
  IntentError,
  parts,
  positive,
  type EntityRequest,
} from "./contract";

import { inventory, inventoryKinds, type PageLoader } from "./inventory";

const kinds = {
  ...inventoryKinds,
  app: "APP",
  repository: "REPOSITORY",
  codebase: "CODEBASE",
  worktree: "WORKTREE",
  workflow: "WORKFLOW",
  "workflow-run": "WORKFLOW_RUN",
  command: "COMMAND",
  "command-run": "COMMAND_RUN",
  skill: "SKILL",
  "skill-group": "SKILL_GROUP",
  agent: "AGENT",
  "agent-job": "AGENT_JOB",
  build: "BUILD",
  plan: "PLAN",
  session: "SESSION",
  ticket: "JIRA_TICKET",
  "pull-request": "GITHUB_PULL_REQUEST",
  "gitlab-merge-request": "GITLAB_MERGE_REQUEST",
  "gitlab-pipeline": "GITLAB_PIPELINE",
  "gitlab-job": "GITLAB_JOB",
  "github-run": "GITHUB_ACTIONS_RUN",
  "github-job": "GITHUB_JOB",
  "github-thread": "GITHUB_THREAD",
  "gitlab-discussion": "GITLAB_DISCUSSION",
  notification: "NOTIFICATION",
} as const;

type Prefix = keyof typeof kinds;
type Item = {
  key: string;
  kind: string;
  title: string;
  href: string;
  status?: string | null;
  updatedAt?: string;
};
const enc = encodeURIComponent;
const option = (key: string, title: string): Item => ({
  key,
  title: display(title),
  kind: "OPTION",
  href: "",
});

async function options(input: EntityRequest, services: ServerServices) {
  const { query, optionsFor, target } = input;
  if (!target) throw new IntentError("Select a target first.", 400);
  if (optionsFor === "assignReviewers") {
    const [id] = parts(target, "worktree");
    const current = await services.reviewersService.worktreeReviewerAssignment(
      id,
      true,
      false,
      true,
    );
    const candidates = new Set(
      current.requirements.flatMap((rule) => rule.candidateReviewerIds),
    );
    return current.requestOpen
      ? current.reviewers
          .filter((person) => candidates.has(person.id))
          .map((person) => {
            const handle = "@" + person.username;
            const title = [person.name, handle, person.username].find(
              (candidate) => candidate.toLowerCase() === query?.toLowerCase(),
            );
            return option(
              person.id,
              title ||
                (person.name && person.name !== person.username
                  ? person.name + " (" + handle + ")"
                  : handle),
            );
          })
      : [];
  }
  const [key] = parts(target, "ticket");
  if (optionsFor === "jiraAssign") {
    let users = await services.jiraService.assignableUsers(key, query);
    if (
      query &&
      query.length <= 128 &&
      !users.some(
        (person) =>
          person.accountId === query ||
          person.displayName.toLowerCase() === query.toLowerCase(),
      )
    ) {
      const exact = await services.jiraService
        .assignableUsers(key, "", query)
        .catch(() => []);
      users = [
        ...exact.filter((person) => person.accountId === query),
        ...users,
      ];
    }
    return users.flatMap((person) =>
      person.accountId ? [option(person.accountId, person.displayName)] : [],
    );
  }
  return (await services.jiraService.ticketTransitions(key))
    .filter((step) => !step.unresolvedRequiredFields?.length)
    .map((step) =>
      option(
        step.id,
        query && step.name.toLowerCase() === query.toLowerCase()
          ? step.name
          : step.toStatus || step.name,
      ),
    );
}

function savedJobs(raw: string) {
  try {
    const rows: unknown = JSON.parse(raw);
    return Array.isArray(rows)
      ? rows.filter(
          (row): row is { id: string; name: string; status: string } =>
            row &&
            typeof row.id === "string" &&
            typeof row.name === "string" &&
            typeof row.status === "string" &&
            !row.retried,
        )
      : [];
  } catch {
    return [];
  }
}

function jiraStatus(raw: string | null) {
  try {
    const status = raw && JSON.parse(raw)?.fields?.status?.name;
    return typeof status === "string" ? display(status) : null;
  } catch {
    return null;
  }
}

/** Project only small, navigable metadata. In particular, globalSearch subtitles
 * can contain prompts, absolute paths and hostnames and are not entity data. */
export async function findEntities(body: unknown, services: ServerServices) {
  const request = entityRequest.safeParse(body);
  if (!request.success) throw new IntentError("Invalid entity request.", 400);
  const input = request.data;
  const { keys, query = "", kind, status } = input;
  const limit = input.limit ?? (keys ? keys.length : 20);
  const needle = query.toLowerCase();
  const matches = (item: Item) =>
    !needle ||
    [
      item.key,
      item.title,
      item.kind.replaceAll("_", " "),
      item.status ?? "",
    ].some((value) => value.toLowerCase().includes(needle));
  if (input.optionsFor) {
    const all = await options(input, services);
    const byId = all.filter((item) => item.key === query);
    const exact = all.filter((item) => item.title.toLowerCase() === needle);
    // Never truncate two people with the same display name to a single selection.
    if (byId.length || exact.length)
      return { items: byId.length ? byId : exact };
    return { items: all.filter(matches).slice(0, input.limit ?? 100) };
  }
  if (keys && !keys.length) return { items: [] };

  const db = await getPrismaClient();
  const results = new Map<string, Item>();
  const splitFilter = (text?: string) =>
    text
      ?.split(",")
      .map((part) => part.trim().toUpperCase().replace(/[ -]/g, "_"))
      .filter(Boolean) ?? [];
  const normalized = splitFilter(kind);
  const states = new Set(splitFilter(status));
  const equivalents: Record<string, string[]> = {
    FAILED: ["FAILURE", "ERROR", "TIMED_OUT", "STARTUP_FAILURE"],
    RUNNING: ["IN_PROGRESS"],
    IN_PROGRESS: ["RUNNING"],
    SUCCEEDED: ["SUCCESS", "COMPLETED"],
    CANCELLED: ["CANCELED"],
    OPEN: ["OPENED"],
  };
  for (const requested of [...states]) {
    if (Object.hasOwn(equivalents, requested))
      for (const equivalent of equivalents[requested]) states.add(equivalent);
  }
  const want = (prefix: Prefix) =>
    (!normalized.length ||
      normalized.includes(kinds[prefix]) ||
      normalized.includes(prefix.toUpperCase().replaceAll("-", "_"))) &&
    (!keys || keys.some((key) => key.startsWith(prefix + ":")));
  const distinctKeys = keys && [...new Set(keys)];
  const ids = (prefix: Prefix, count = 1) =>
    distinctKeys
      ?.filter((key) => key.startsWith(prefix + ":"))
      .map((key) => parts(key, prefix, count));
  // Titles, computed statuses and nested CI jobs can only be matched after
  // projection. Read newest first until this source contributes enough matches.
  async function* batches<T>(load: PageLoader<T>) {
    const before = results.size;
    let skip = 0;
    for (;;) {
      const take = skip > 0 || keys || query || status ? 100 : limit;
      const batch = await load({ skip, take });
      if (!batch.length) return;
      yield batch;
      if (
        batch.length < take ||
        (distinctKeys
          ? results.size === distinctKeys.length
          : results.size - before >= limit)
      )
        return;
      skip += take;
    }
  }
  async function* rows<T>(load: PageLoader<T>) {
    for await (const batch of batches(load)) yield* batch;
  }
  const newest = [{ updatedAt: "desc" as const }, { id: "asc" as const }];
  const base = { id: true, updatedAt: true } as const;
  const named = { ...base, name: true } as const;
  const where = (prefix: Prefix) =>
    keys ? { id: { in: ids(prefix)!.map(([id]) => id) } } : {};
  const nameFilter = (prefix: Prefix) =>
    keys || !query
      ? where(prefix)
      : { OR: [{ name: { contains: query } }, { id: { contains: query } }] };
  const state = states.size ? { status: { in: [...states] } } : {};
  function add(
    prefix: Prefix,
    fields: string[],
    title: string,
    href: string,
    current?: string | null,
    date?: Date | string | null,
  ) {
    if (!want(prefix)) return;
    const key = [
      prefix,
      ...fields.map((field, index) =>
        prefix === "pull-request" && index === 0
          ? field.split("/").map(enc).join("/")
          : enc(field),
      ),
    ].join(":");
    if (
      key.length > 1024 ||
      (keys && !keys.includes(key)) ||
      (states.size &&
        (!current ||
          !states.has(current.toUpperCase().replace(/[ -]/g, "_")))) ||
      results.has(key)
    )
      return;
    const item: Item = {
      key,
      kind: kinds[prefix],
      title: display(title),
      href,
      status: current,
      updatedAt:
        date instanceof Date ? date.toISOString() : (date ?? undefined),
    };
    if (matches(item)) results.set(key, item);
  }

  if (!states.size && want("app"))
    for await (const row of rows((page) =>
      db.app.findMany({
        ...page,
        orderBy: newest,
        where: nameFilter("app"),
        select: named,
      }),
    ))
      add(
        "app",
        [row.id],
        row.name,
        "/dashboard/apps/" + enc(row.id),
        null,
        row.updatedAt,
      );
  if (!states.size && want("repository"))
    for await (const row of rows((page) =>
      db.codebaseRepository.findMany({
        ...page,
        orderBy: newest,
        where: nameFilter("repository"),
        select: named,
      }),
    ))
      add(
        "repository",
        [row.id],
        row.name,
        "/dashboard/codebases/repositories/" + enc(row.id),
        null,
        row.updatedAt,
      );
  if (want("codebase"))
    for await (const row of rows((page) =>
      db.codebase.findMany({
        ...page,
        orderBy: newest,
        where: where("codebase"),
        select: {
          ...base,
          availability: true,
          repository: { select: { name: true } },
          agent: { select: { name: true } },
        },
      }),
    ))
      add(
        "codebase",
        [row.id],
        row.repository.name + " · " + row.agent.name,
        "/dashboard/codebases/" + enc(row.id),
        row.availability,
        row.updatedAt,
      );
  if (want("worktree"))
    for await (const row of rows((page) =>
      db.worktree.findMany({
        ...page,
        orderBy: newest,
        where: { ...where("worktree"), missingAt: null },
        select: {
          ...base,
          branch: true,
          availability: true,
          codebase: { select: { repository: { select: { name: true } } } },
        },
      }),
    ))
      add(
        "worktree",
        [row.id],
        row.codebase.repository.name +
          " · " +
          (row.branch ?? row.id.slice(0, 8)),
        "/dashboard/worktrees/" + enc(row.id),
        row.availability,
        row.updatedAt,
      );
  if (want("workflow"))
    for await (const row of rows((page) =>
      db.workflow.findMany({
        ...page,
        orderBy: newest,
        where: { ...nameFilter("workflow"), archivedAt: null },
        select: { ...named, enabled: true },
      }),
    ))
      add(
        "workflow",
        [row.id],
        row.name,
        "/dashboard/workflows/" + enc(row.id),
        row.enabled ? "ENABLED" : "DISABLED",
        row.updatedAt,
      );
  if (want("workflow-run"))
    for await (const row of rows((page) =>
      db.workflowRun.findMany({
        ...page,
        orderBy: newest,
        where: { ...where("workflow-run"), ...state, archivedAt: null },
        select: {
          ...base,
          displayNumber: true,
          status: true,
          workflow: { select: { name: true } },
        },
      }),
    ))
      add(
        "workflow-run",
        [row.id],
        row.workflow.name + " #" + row.displayNumber,
        "/dashboard/workflows/runs/" + enc(row.id),
        row.status,
        row.updatedAt,
      );
  if (!states.size && want("command"))
    for await (const row of rows((page) =>
      db.commandDefinition.findMany({
        ...page,
        orderBy: newest,
        where: { ...nameFilter("command"), archivedAt: null },
        select: named,
      }),
    ))
      add(
        "command",
        [row.id],
        row.name,
        "/dashboard/commands/" + enc(row.id) + "/edit",
        null,
        row.updatedAt,
      );
  if (want("command-run"))
    for await (const row of rows((page) =>
      db.commandRun.findMany({
        ...page,
        orderBy: newest,
        where: { ...where("command-run"), ...state, archivedAt: null },
        select: { ...base, displayNumber: true, status: true },
      }),
    ))
      add(
        "command-run",
        [row.id],
        "Command run #" + row.displayNumber,
        "/dashboard/commands/runs/" + enc(row.id),
        row.status,
        row.updatedAt,
      );
  if (!states.size && want("skill"))
    for await (const row of rows((page) =>
      db.skill.findMany({
        ...page,
        orderBy: newest,
        where: { ...nameFilter("skill"), deletedAt: null },
        select: named,
      }),
    ))
      add(
        "skill",
        [row.id],
        row.name,
        "/ai/skills/" + enc(row.id),
        null,
        row.updatedAt,
      );
  if (!states.size && want("skill-group"))
    for await (const row of rows((page) =>
      db.skillGroup.findMany({
        ...page,
        orderBy: newest,
        where: nameFilter("skill-group"),
        select: named,
      }),
    ))
      add(
        "skill-group",
        [row.id],
        row.name,
        "/ai/skills/groups/" + enc(row.id),
        null,
        row.updatedAt,
      );
  if (want("agent"))
    for await (const row of rows((page) =>
      db.agent.findMany({
        ...page,
        orderBy: newest,
        where: nameFilter("agent"),
        select: {
          ...named,
          disconnectedAt: true,
          lastSeenAt: true,
          heartbeatIntervalSeconds: true,
        },
      }),
    ))
      add(
        "agent",
        [row.id],
        row.name,
        "/dashboard/agents/" + enc(row.id),
        agentConnectionStatus(row),
        row.updatedAt,
      );
  if (want("agent-job"))
    for await (const row of rows((page) =>
      db.agentJob.findMany({
        ...page,
        orderBy: newest,
        where: { ...where("agent-job"), ...state, visibility: "USER" },
        select: { ...base, kind: true, status: true },
      }),
    ))
      add(
        "agent-job",
        [row.id],
        row.kind + " · " + row.id.slice(0, 8),
        "/dashboard/jobs/" + enc(row.id),
        row.status,
        row.updatedAt,
      );
  if (want("build"))
    for await (const row of rows((page) =>
      db.build.findMany({
        ...page,
        orderBy: newest,
        where: { ...where("build"), ...state },
        select: {
          ...base,
          action: true,
          status: true,
          configuration: { select: { name: true } },
          androidConfiguration: { select: { name: true } },
        },
      }),
    ))
      add(
        "build",
        [row.id],
        (row.configuration?.name ??
          row.androidConfiguration?.name ??
          row.action) +
          " · " +
          row.id.slice(0, 8),
        "/dashboard/builds/" + enc(row.id),
        row.status,
        row.updatedAt,
      );
  for (const prefix of ["plan", "session"] as const)
    if (want(prefix)) {
      const n = Number(query.replace(/^.*?#/, ""));
      const byNumber =
        !keys && Number.isInteger(n) && n > 0 && n < 2147483648
          ? { displayNumber: n }
          : {};
      for await (const row of rows((page) =>
        db.agentRun.findMany({
          ...page,
          orderBy: newest,
          where: {
            ...where(prefix),
            ...state,
            ...byNumber,
            kind: kinds[prefix],
            archivedAt: null,
          },
          select: { ...base, status: true, displayNumber: true },
        }),
      ))
        add(
          prefix,
          [row.id],
          (prefix === "plan" ? "Plan" : "Session") + " #" + row.displayNumber,
          "/ai/" + prefix + "s/" + enc(row.id),
          row.status,
          row.updatedAt,
        );
    }
  if ((!states.size || states.has("ACTIVE")) && want("notification"))
    for await (const row of rows((page) =>
      db.appNotification.findMany({
        ...page,
        orderBy: newest,
        where: {
          ...where("notification"),
          sidebarRequested: true,
          sidebarDismissedAt: null,
        },
        select: { ...base, typeKey: true },
      }),
    ))
      add(
        "notification",
        [row.id],
        row.typeKey + " · " + row.id.slice(0, 8),
        "/dashboard/notifications",
        "ACTIVE",
        row.updatedAt,
      );
  if (want("ticket"))
    for await (const row of rows((page) =>
      db.jiraCachedTicket.findMany({
        ...page,
        orderBy: [{ updatedAt: "desc" }, { issueKey: "asc" }],
        where: keys
          ? { issueKey: { in: ids("ticket")!.map(([id]) => id) } }
          : query
            ? { issueKey: { contains: query } }
            : {},
        select: {
          issueKey: true,
          summaryJson: true,
          summaryFetchedAt: true,
          detailJson: true,
          detailFetchedAt: true,
          updatedAt: true,
        },
      }),
    ))
      add(
        "ticket",
        [row.issueKey],
        row.issueKey,
        "/jira/tickets/" + enc(row.issueKey),
        jiraStatus(
          row.detailFetchedAt &&
            (!row.summaryFetchedAt ||
              row.detailFetchedAt > row.summaryFetchedAt)
            ? (row.detailJson ?? row.summaryJson)
            : (row.summaryJson ?? row.detailJson),
        ),
        row.updatedAt,
      );
  if (want("pull-request"))
    for await (const row of rows((page) =>
      db.worktreePullRequest.findMany({
        ...page,
        orderBy: [{ updatedAt: "desc" }, { worktreeId: "asc" }],
        where: keys
          ? {
              OR: ids("pull-request", 2)!.map(
                ([repositoryNameWithOwner, num]) => ({
                  repositoryNameWithOwner,
                  number: positive(num),
                }),
              ),
            }
          : {},
        select: {
          repositoryNameWithOwner: true,
          number: true,
          state: true,
          updatedAt: true,
        },
      }),
    )) {
      const repo = row.repositoryNameWithOwner;
      add(
        "pull-request",
        [repo, String(row.number)],
        repo + " #" + row.number,
        "/github/pull-requests/" +
          repo.split("/").map(enc).join("/") +
          "/" +
          row.number,
        row.state,
        row.updatedAt,
      );
    }
  if (want("gitlab-merge-request"))
    for await (const row of rows((page) =>
      db.worktreeGitLabMergeRequest.findMany({
        ...page,
        orderBy: [{ updatedAt: "desc" }, { worktreeId: "asc" }],
        where: keys
          ? {
              OR: ids("gitlab-merge-request", 2)!.map(([projectId, num]) => ({
                projectId,
                iid: positive(num),
              })),
            }
          : {},
        select: { projectId: true, iid: true, state: true, updatedAt: true },
      }),
    ))
      add(
        "gitlab-merge-request",
        [row.projectId, String(row.iid)],
        row.projectId + " !" + row.iid,
        "/gitlab/merge-requests/" + enc(row.projectId) + "/" + row.iid,
        row.state,
        row.updatedAt,
      );

  if (want("github-run") || want("github-job")) {
    const requested = [
      ...(ids("github-run", 2) ?? []).map(([, workflowRunId]) => ({
        workflowRunId,
      })),
      ...(ids("github-job", 3) ?? []).map(([, checkSuiteId]) => ({
        checkSuiteId,
      })),
    ];
    for await (const batch of batches((page) =>
      db.gitHubPipelineRecord.findMany({
        ...page,
        orderBy: newest,
        where: { isCurrent: true, ...(keys ? { OR: requested } : {}) },
        select: {
          name: true,
          runNumber: true,
          workflowRunId: true,
          status: true,
          checkSuiteId: true,
          jobsJson: true,
          updatedAt: true,
          snapshot: {
            select: { repositoryGithubId: true, repositoryNameWithOwner: true },
          },
        },
      }),
    )) {
      const origin = (name: string) => "github.com/" + name.toLowerCase();
      const repos = await db.codebaseRepository.findMany({
        where: {
          canonicalOrigin: {
            in: batch.map((row) =>
              origin(row.snapshot.repositoryNameWithOwner),
            ),
          },
        },
        select: { id: true, canonicalOrigin: true },
      });
      const lookup = new Map(repos.map((row) => [row.canonicalOrigin, row.id]));
      for (const row of batch) {
        const repo = lookup.get(origin(row.snapshot.repositoryNameWithOwner));
        if (!repo || !row.workflowRunId) continue;
        const title = row.name + (row.runNumber ? " #" + row.runNumber : "");
        const href = "/github/actions?repository=" + enc(repo);
        add(
          "github-run",
          [repo, row.workflowRunId],
          title,
          href,
          row.status,
          row.updatedAt,
        );
        if (row.checkSuiteId && want("github-job"))
          for (const job of savedJobs(row.jobsJson))
            add(
              "github-job",
              [row.snapshot.repositoryGithubId, row.checkSuiteId, job.id],
              title + " · " + job.name,
              href,
              job.status,
              row.updatedAt,
            );
      }
    }
  }
  if (want("gitlab-pipeline") || want("gitlab-job")) {
    const requested = [
      ...(ids("gitlab-pipeline", 2) ?? []),
      ...(ids("gitlab-job", 3) ?? []),
    ].map(([projectId, pipelineId]) => ({
      pipelineId,
      snapshot: { projectId },
    }));
    for await (const batch of batches((page) =>
      db.gitLabPipelineRecord.findMany({
        ...page,
        orderBy: newest,
        where: keys ? { OR: requested } : {},
        select: {
          pipelineId: true,
          status: true,
          updatedAt: true,
          jobsJson: true,
          snapshot: { select: { projectId: true } },
        },
      }),
    )) {
      for (const row of batch) {
        const project = row.snapshot.projectId;
        const title = project + " #" + row.pipelineId;
        const href =
          "/gitlab/pipelines?project=" +
          enc(project) +
          "&pipeline=" +
          enc(row.pipelineId);
        add(
          "gitlab-pipeline",
          [project, row.pipelineId],
          title,
          href,
          row.status,
          row.updatedAt,
        );
        if (want("gitlab-job"))
          for (const job of savedJobs(row.jobsJson))
            add(
              "gitlab-job",
              [project, row.pipelineId, job.id],
              title + " · " + job.name,
              href,
              job.status,
              row.updatedAt,
            );
      }
    }
  }
  // A saved detail can be reachable in the app without a local worktree.
  // Only make a live provider lookup for an explicit, uncached single detail.
  if (keys?.length === 1 && !results.size && !query && !status) {
    const [key] = keys;
    if (want("ticket")) {
      const [issue] = parts(key, "ticket");
      const row = await services.jiraService
        .ticketActionState(issue)
        .catch(() => null);
      if (row?.key === issue)
        add(
          "ticket",
          [issue],
          issue,
          "/jira/tickets/" + enc(issue),
          row.status,
          row.updatedAt,
        );
    } else if (want("pull-request")) {
      const [repo, num] = parts(key, "pull-request", 2);
      const [owner, name, ...extra] = repo.split("/");
      const number = positive(num);
      if (owner && name && !extra.length) {
        const row = await services.gitHubService
          .pullRequestAutomationState(owner, name, number)
          .catch(() => null);
        if (row)
          add(
            "pull-request",
            [repo, num],
            repo + " #" + num,
            "/github/pull-requests/" + enc(owner) + "/" + enc(name) + "/" + num,
            row.state,
          );
      }
    } else if (want("gitlab-merge-request")) {
      const [project, num] = parts(key, "gitlab-merge-request", 2);
      const row = await services.gitLabService
        .mergeRequestState(project, positive(num), false)
        .catch(() => null);
      if (row && row.projectId === project && String(row.iid) === num)
        add(
          "gitlab-merge-request",
          [project, num],
          project + " !" + num,
          "/gitlab/merge-requests/" + enc(project) + "/" + num,
          row.state,
          row.updatedAt,
        );
    }
  }

  // Mixed-provider suggestions should still work on a server configured with
  // only one of the two integrations. A single explicit provider reports its error.
  const paired = want("github-thread") && want("gitlab-discussion");
  function unavailable(error: unknown) {
    if (!paired) throw error;
    return { threads: [] };
  }
  // Only query remote discussion providers on explicit requests. General searches
  // and indexing must not cause live fan-out across every connected repository.
  if ((keys || normalized.length) && want("github-thread")) {
    const requested = ids("github-thread")?.map(([id]) => id);
    const api = services.gitHubService;
    const threads = requested
      ? (
          await api
            .reviewThreadStates(requested)
            .catch((error) => unavailable(error).threads)
        )
          .filter((row) => row.pullRequest.state === "OPEN")
          .map((row) => ({
            id: row.id,
            title:
              row.pullRequest.repository.nameWithOwner +
              " #" +
              row.pullRequest.number,
            resolved: row.isResolved,
            updatedAt: row.comments.nodes.at(-1)?.updatedAt,
          }))
      : (await api.reviewThreads().catch(unavailable)).threads.map((row) => ({
          id: row.id,
          title:
            row.pullRequest.repositoryNameWithOwner +
            " #" +
            row.pullRequest.number,
          resolved: row.isResolved,
          updatedAt: row.replies.at(-1)?.updatedAt ?? row.rootComment.updatedAt,
        }));
    for (const row of threads)
      add(
        "github-thread",
        [row.id],
        row.title + " · " + row.id.slice(-8),
        "/github/comments",
        row.resolved ? "RESOLVED" : "OPEN",
        row.updatedAt,
      );
  }
  if ((keys || normalized.length) && want("gitlab-discussion")) {
    const targets = ids("gitlab-discussion", 3);
    const load = async (target?: {
      projectId: string;
      iid: number;
      discussionId: string;
    }) =>
      services.gitLabService
        .comments({
          ...target,
          includeOtherAuthors: true,
          first: target ? 1 : Math.min(50, limit),
        })
        .catch((error) => {
          // The service and route can be bundled separately by Next, so they
          // may have different GitLabRequestError constructors.
          if (
            target &&
            error instanceof Error &&
            error.name === "GitLabRequestError" &&
            "statusCode" in error &&
            error.statusCode === 404
          )
            return { threads: [] };
          return unavailable(error);
        });
    const threads = targets
      ? (
          await mapIntegrationRequests(
            targets.map(([projectId, iid, discussionId]) => ({
              projectId,
              iid: positive(iid),
              discussionId,
            })),
            load,
          )
        ).flatMap((page) => page.threads)
      : (await load()).threads;
    for (const row of threads) {
      const mr = row.mergeRequest;
      const notes = row.discussion.notes;
      add(
        "gitlab-discussion",
        [mr.projectId, String(mr.iid), row.discussion.id],
        mr.projectId + " !" + mr.iid + " · " + row.discussion.id.slice(-8),
        "/gitlab/comments",
        notes.some((note) => note.resolvable && !note.resolved)
          ? "OPEN"
          : "RESOLVED",
        notes.at(-1)?.updatedAt,
      );
    }
  }
  if (keys || normalized.length) {
    for await (const row of inventory(input, want, services, rows, states))
      add(row.prefix, [row.id], row.title, row.href, row.status, row.date);
  }
  const items = keys
    ? keys.flatMap((key) => results.get(key) ?? [])
    : [...results.values()].sort((a, b) =>
        (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""),
      );
  return { items: items.slice(0, limit) };
}
