import {
  ActiveAgentProvider,
  useActiveAgent,
} from "@/components/active-agent/active-agent-provider";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { AnchorHTMLAttributes, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  controlPlaneRequest,
  controlPlaneSubscriptions,
} from "@/lib/control-plane-client";

import {
  applyJiraTicketToWorktreeOverview,
  displayedWorktreePath,
  defaultBranchSections,
  filterWorktreeAgentGroups,
  worktreeBranchIsTaken,
  WorktreesPage,
  worktreeChangeActionState,
} from "./worktrees-page";
import type { Worktree, WorktreeAgentGroup, WorktreeOverview } from "./types";

vi.mock("@/lib/control-plane-client", () => ({
  onControlPlaneRecovery: vi.fn(() => vi.fn()),
  controlPlaneRequest: vi.fn(),
  controlPlaneSubscriptions: vi.fn(),
  onControlPlaneConnected: vi.fn(() => vi.fn()),
}));

// These cases assert what an event changes on the page, not when. The spacing
// between event-driven reads is covered in src/lib/live-refresh.test.ts.
vi.mock("@/lib/live-refresh", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/live-refresh")>();
  return {
    ...original,
    createLiveRefresh: (
      ...[refresh, options]: Parameters<typeof original.createLiveRefresh>
    ) => original.createLiveRefresh(refresh, { ...options, minIntervalMs: 0 }),
  };
});

const request = vi.mocked(controlPlaneRequest);
const subscriptions = vi.mocked(controlPlaneSubscriptions);
const navigation = vi.hoisted(() => ({ push: vi.fn() }));

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

vi.mock("@/i18n/navigation", () => ({
  Link: ({
    href,
    children,
    ...props
  }: AnchorHTMLAttributes<HTMLAnchorElement> & {
    href: string;
    children: ReactNode;
  }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
  useRouter: () => ({ push: navigation.push }),
}));

class ResizeObserverMock {
  observe() {}
  unobserve() {}
  disconnect() {}
}

Object.defineProperties(HTMLElement.prototype, {
  hasPointerCapture: { configurable: true, value: () => false },
  releasePointerCapture: { configurable: true, value: () => undefined },
  setPointerCapture: { configurable: true, value: () => undefined },
});

export type WorktreesPageTestSection =
  "helpers" | "cards" | "details" | "filters" | "fetch";

function WorktreeFocusControls() {
  const { selectAgent } = useActiveAgent();
  return (
    <>
      <button onClick={() => selectAgent("agent-without-worktrees")}>
        Focus empty agent
      </button>
      <button onClick={() => selectAgent(null)}>Clear focus</button>
    </>
  );
}

export function registerWorktreesPageTests(
  section: WorktreesPageTestSection,
): void {
  if (section === "helpers") {
    describe("displayedWorktreePath", () => {
      test("uses the full path without a base and outside a configured base", () => {
        expect(displayedWorktreePath("/Users/test/repo", null)).toBe(
          "/Users/test/repo",
        );
        expect(
          displayedWorktreePath(
            "/Users/test/worktrees/repo",
            "/Users/test/repos",
          ),
        ).toBe("/Users/test/worktrees/repo");
      });

      test("uses a relative path inside a configured base", () => {
        expect(
          displayedWorktreePath(
            "/Users/test/repos/project",
            "/Users/test/repos",
          ),
        ).toBe("project");
      });
    });

    describe("applyJiraTicketToWorktreeOverview", () => {
      test("updates every worktree linked to the changed Jira ticket", () => {
        const overview = {
          agents: [
            {
              codebases: [
                {
                  worktrees: [
                    {
                      id: "worktree-1",
                      ticketKey: "AIDE-24",
                      ticketTitle: "Old title",
                      ticketStatus: "In Progress",
                    },
                    {
                      id: "worktree-2",
                      ticketKey: "AIDE-25",
                      ticketTitle: "Other title",
                      ticketStatus: "Selected",
                    },
                  ],
                },
              ],
            },
          ],
        } as WorktreeOverview;

        const updated = applyJiraTicketToWorktreeOverview(overview, {
          key: "aide-24",
          summary: "New title",
          status: "Done",
        });

        expect(updated.agents[0]?.codebases[0]?.worktrees).toEqual([
          expect.objectContaining({
            id: "worktree-1",
            ticketTitle: "New title",
            ticketStatus: "Done",
          }),
          expect.objectContaining({
            id: "worktree-2",
            ticketTitle: "Other title",
            ticketStatus: "Selected",
          }),
        ]);
      });
    });

    describe("worktreeChangeActionState", () => {
      test("chooses stage, unstage, and disabled change actions", () => {
        expect(
          worktreeChangeActionState({
            hasStagedChanges: false,
            hasUnstagedChanges: false,
          }),
        ).toEqual({ hasChanges: false, stageOperation: "STAGE_ALL" });
        expect(
          worktreeChangeActionState({
            hasStagedChanges: true,
            hasUnstagedChanges: false,
          }),
        ).toEqual({ hasChanges: true, stageOperation: "UNSTAGE_ALL" });
        expect(
          worktreeChangeActionState({
            hasStagedChanges: true,
            hasUnstagedChanges: true,
          }),
        ).toEqual({ hasChanges: true, stageOperation: "STAGE_ALL" });
      });
    });

    describe("worktreeBranchIsTaken", () => {
      test("finds a branch held by a sibling outside the rendered group", () => {
        const overview = {
          agents: [
            {
              codebases: [
                {
                  codebase: { id: "codebase-1" },
                  worktrees: [
                    { id: "worktree-1", branch: "feature/AIDE-106" },
                    { id: "worktree-2", branch: "main" },
                  ],
                },
              ],
            },
          ],
        } as WorktreeOverview;

        expect(
          worktreeBranchIsTaken(overview, "codebase-1", "main", "worktree-1"),
        ).toBe(true);
      });
    });

    describe("filterWorktreeAgentGroups", () => {
      const groups = [
        {
          agent: {
            id: "agent-1",
            name: "Studio Mac",
            hostname: "studio.local",
          },
          codebases: [
            {
              repository: {
                id: "repository-1",
                name: "Codex",
                description: "Agent development environment",
                canonicalOrigin: "github.com/openai/codex",
                displayOrigin: "github.com/openai/codex",
              },
              codebase: {
                id: "codebase-1",
                folder: "/workspaces/codex",
                observedOrigin: "git@github.com:openai/codex.git",
                branch: "main",
                defaultBranch: "main",
              },
              worktrees: [
                {
                  id: "worktree-1",
                  branch: "feature/AIDE-24",
                  folder: "/workspaces/codex-aide-24",
                  relativePath: "codex-aide-24",
                  ticketKey: "AIDE-24",
                  ticketTitle: "Add worktrees page",
                  ticketStatus: "In Progress",
                  hasStagedChanges: false,
                  hasUnstagedChanges: true,
                  pullRequest: null,
                  tags: [],
                },
              ],
            },
          ],
        },
        {
          agent: { id: "agent-2", name: "Laptop", hostname: "laptop.local" },
          codebases: [
            {
              repository: {
                id: "repository-2",
                name: "Payments",
                description: "Billing application",
                canonicalOrigin: "github.com/openai/payments",
                displayOrigin: "github.com/openai/payments",
              },
              codebase: {
                id: "codebase-2",
                folder: "/workspaces/payments",
                observedOrigin: "git@github.com:openai/payments.git",
                branch: "main",
                defaultBranch: "main",
              },
              worktrees: [
                {
                  id: "worktree-2",
                  branch: "feature/PAY-9",
                  folder: "/workspaces/payments-pay-9",
                  relativePath: "payments-pay-9",
                  ticketKey: "PAY-9",
                  ticketTitle: "Retry failed payment",
                  ticketStatus: "Selected",
                  hasStagedChanges: false,
                  hasUnstagedChanges: false,
                  pullRequest: null,
                  tags: [],
                },
              ],
            },
          ],
        },
      ] as unknown as WorktreeAgentGroup[];

      test.each([
        ["AIDE-24", "agent-1"],
        ["studio.local", "agent-1"],
        ["Codex", "agent-1"],
        ["In Progress", "agent-1"],
        ["/workspaces/payments", "agent-2"],
      ])("searches all worktree metadata for %s", (query, agentId) => {
        const result = filterWorktreeAgentGroups(groups, {
          query,
          agentId: null,
          repositoryId: null,
          dirty: null,
          nonDefaultBranch: false,
        });
        expect(result.map((group) => group.agent.id)).toEqual([agentId]);
      });

      test("keeps only dirty or only clean worktrees", () => {
        expect(
          filterWorktreeAgentGroups(groups, {
            query: "",
            agentId: null,
            repositoryId: null,
            dirty: true,
            nonDefaultBranch: false,
          }).map((group) => group.agent.id),
        ).toEqual(["agent-1"]);
        expect(
          filterWorktreeAgentGroups(groups, {
            query: "",
            agentId: null,
            repositoryId: null,
            dirty: false,
            nonDefaultBranch: false,
          }).map((group) => group.agent.id),
        ).toEqual(["agent-2"]);
      });

      test("applies the changes filter alongside a search query", () => {
        expect(
          filterWorktreeAgentGroups(groups, {
            query: "Studio Mac",
            agentId: null,
            repositoryId: null,
            dirty: false,
            nonDefaultBranch: false,
          }),
        ).toEqual([]);
      });

      test("combines agent and repository filters", () => {
        expect(
          filterWorktreeAgentGroups(groups, {
            query: "",
            agentId: "agent-2",
            repositoryId: "repository-2",
            dirty: null,
            nonDefaultBranch: false,
          }).map((group) => group.agent.id),
        ).toEqual(["agent-2"]);
        expect(
          filterWorktreeAgentGroups(groups, {
            query: "",
            agentId: "agent-1",
            repositoryId: "repository-2",
            dirty: null,
            nonDefaultBranch: false,
          }),
        ).toEqual([]);
      });

      test("open pull requests includes drafts and combines with the other filters", () => {
        const candidates = structuredClone(groups);
        const group = candidates[0]!.codebases[0]!;
        const base = group.worktrees[0]!;
        group.worktrees = ["OPEN", "OPEN", "CLOSED", "MERGED", null].map(
          (state, index) => ({
            ...base,
            id: `candidate-${index}`,
            pullRequest: state
              ? ({ state, isDraft: index === 1 } as Worktree["pullRequest"])
              : null,
          }),
        );
        const filters = {
          query: "Codex",
          agentId: "agent-1",
          repositoryId: "repository-1",
          dirty: true,
          nonDefaultBranch: false,
          openPullRequests: true,
        };
        expect(
          filterWorktreeAgentGroups(
            candidates,
            filters,
          )[0]!.codebases[0]!.worktrees.map((item) => item.id),
        ).toEqual(["candidate-0", "candidate-1"]);
        expect(
          filterWorktreeAgentGroups(candidates, { ...filters, dirty: false }),
        ).toEqual([]);
      });

      test("filters non-default branches and combines with dirty state", () => {
        const result = filterWorktreeAgentGroups(groups, {
          query: "",
          agentId: null,
          repositoryId: null,
          dirty: true,
          nonDefaultBranch: true,
        });

        expect(result.map((group) => group.agent.id)).toEqual(["agent-1"]);
      });

      test("includes detached and non-default worktrees when remote default is unknown", () => {
        const candidates = structuredClone(groups);
        candidates[0]!.codebases[0]!.worktrees[0]!.branch = null;
        candidates[1]!.codebases[0]!.codebase.defaultBranch = null;

        const result = filterWorktreeAgentGroups(candidates, {
          query: "",
          agentId: null,
          repositoryId: null,
          dirty: null,
          nonDefaultBranch: true,
        });

        expect(result.map((group) => group.agent.id)).toEqual([
          "agent-1",
          "agent-2",
        ]);
      });

      test("keeps checkout subgroups in place and stably puts defaults last inside each", () => {
        const agentGroup = groups[0]!;
        const source = agentGroup.codebases[0]!;
        const worktree = source.worktrees[0]!;
        const entries = [
          {
            agentGroup,
            group: {
              ...source,
              worktrees: [
                {
                  ...worktree,
                  id: "release",
                  branch: "release/1",
                  isDefaultBranch: true,
                },
                {
                  ...worktree,
                  id: "explicit-feature",
                  branch: "main",
                  isDefaultBranch: false,
                },
                { ...worktree, id: "fallback-default", branch: "main" },
                { ...worktree, id: "detached", branch: null },
                { ...worktree, id: "feature", branch: "feature/AIDE-25" },
              ],
            },
          },
          {
            agentGroup,
            group: {
              ...source,
              codebase: { ...source.codebase, id: "default-only" },
              worktrees: [
                { ...worktree, id: "default-only", isDefaultBranch: true },
              ],
            },
          },
          {
            agentGroup,
            group: {
              ...source,
              codebase: { ...source.codebase, id: "feature-only" },
              worktrees: [
                { ...worktree, id: "feature-only", isDefaultBranch: false },
              ],
            },
          },
          {
            agentGroup,
            group: {
              ...source,
              codebase: { ...source.codebase, id: "empty" },
              worktrees: [],
            },
          },
        ];
        const original = structuredClone(entries);
        const result = defaultBranchSections(entries);

        expect(result.map(({ group }) => group.codebase.id)).toEqual([
          "codebase-1",
          "default-only",
          "feature-only",
          "empty",
        ]);
        expect(
          result.map(({ group }) => group.worktrees.map(({ id }) => id)),
        ).toEqual([
          [
            "explicit-feature",
            "detached",
            "feature",
            "release",
            "fallback-default",
          ],
          ["default-only"],
          ["feature-only"],
          [],
        ]);
        expect(result.every((entry) => entry.agentGroup === agentGroup)).toBe(
          true,
        );
        expect(entries).toEqual(original);
      });

      test("uses server classification for matched release branches", () => {
        const candidates = structuredClone(groups);
        const worktree = candidates[0]!.codebases[0]!.worktrees[0]!;
        worktree.branch = "release/1.0";
        worktree.isDefaultBranch = true;
        expect(
          filterWorktreeAgentGroups(candidates, {
            query: "",
            agentId: null,
            repositoryId: null,
            dirty: null,
            nonDefaultBranch: true,
          }).map((group) => group.agent.id),
        ).toEqual(["agent-2"]);
      });
    });
  }
  if (section === "helpers") return;

  describe("WorktreesPage", () => {
    beforeEach(() => {
      global.ResizeObserver = ResizeObserverMock;
      window.history.replaceState(null, "", "/dashboard/worktrees");
      window.localStorage.clear();
      navigation.push.mockReset();
      Element.prototype.scrollIntoView = vi.fn();
      subscriptions.mockReturnValue({
        subscribe: vi.fn(() => vi.fn()),
      } as never);
      request.mockResolvedValue({
        worktreeEnrichment: { updates: [], warnings: [], durationMs: 1 },
        worktreeOverview: {
          hiddenCount: 0,
          activeMoves: [],
          settings: {
            editorVariant: "CODE",
            updatedAt: new Date(0).toISOString(),
          },
          tags: [
            {
              id: "tag-1",
              name: "Ready",
              color: "green",
              createdAt: new Date(0).toISOString(),
              updatedAt: new Date(0).toISOString(),
            },
          ],
          agents: [
            {
              agent: {
                id: "agent-1",
                name: "Studio Mac",
                hostname: "studio.local",
                version: "0.1.0",
                osVersion: "macOS",
                architecture: "arm64",
                capabilities: [
                  "worktree.branch",
                  "worktree.branch.rename",
                  "worktree.inspect",
                  "worktree.operation",
                  "worktree.operation.publish",
                  "worktree.watch",
                ],
                baseRepoDirectory: "/workspaces",
                connectionStatus: "ONLINE",
                ipAddress: null,
                lastSeenAt: new Date().toISOString(),
                disconnectedAt: null,
                createdAt: new Date(0).toISOString(),
              },
              codebases: [
                {
                  repository: {
                    id: "repository-1",
                    canonicalOrigin: "github.com/openai/codex",
                    displayOrigin: "github.com/openai/codex",
                    name: "Codex",
                    description: "",
                    jiraBranchRegex: null,
                    keepBaseBranchUpToDate: true,
                    createdAt: new Date(0).toISOString(),
                    updatedAt: new Date(0).toISOString(),
                  },
                  codebase: {
                    id: "codebase-1",
                    folder: "/workspaces/repo",
                    observedOrigin: "git@github.com:openai/codex.git",
                    branch: "main",
                    headSha: "abc",
                    upstream: "origin/main",
                    ahead: 0,
                    behind: 0,
                    syncState: "IN_SYNC",
                    availability: "AVAILABLE",
                    statusError: null,
                    defaultBranch: "main",
                    remoteBranches: ["main"],
                    lastCheckedAt: new Date(0).toISOString(),
                    lastFetchedAt: new Date().toISOString(),
                    lastFetchAttemptAt: null,
                    lastFetchError: null,
                    createdAt: new Date(0).toISOString(),
                    updatedAt: new Date(0).toISOString(),
                  },
                  worktrees: [
                    {
                      id: "worktree-1",
                      codebaseId: "codebase-1",
                      gitDirectory: "/workspaces/repo/.git",
                      folder: "/workspaces/repo",
                      relativePath: ".",
                      primary: true,
                      branch: "feature/AIDE-24",
                      headSha: "abc",
                      upstream: "origin/feature/AIDE-24",
                      ahead: 0,
                      behind: 0,
                      syncState: "IN_SYNC",
                      baseBranch: "main",
                      baseBranchOverride: null,
                      baseAhead: 1,
                      baseBehind: 0,
                      hasStagedChanges: false,
                      hasUnstagedChanges: false,
                      pushStatus: "READY",
                      highlightColor: "blue",
                      availability: "AVAILABLE",
                      statusError: null,
                      ticketKey: "AIDE-24",
                      ticketTitle: "Add worktrees page",
                      ticketStatus: "In Progress",
                      pullRequest: {
                        id: "pull-request-1",
                        number: 17,
                        title: "Add worktrees page",
                        url: "https://github.com/openai/codex/pull/17",
                        repositoryGithubId: "repository-1",
                        repositoryNameWithOwner: "openai/codex",
                        repositoryUrl: "https://github.com/openai/codex",
                        labels: [],
                        jiraKey: "AIDE-24",
                        pipelineStatus: "NONE",
                        pipelines: [],
                        reviewDecision: "NONE",
                        unresolvedReviewThreadCount: 0,
                        createdAt: new Date(0).toISOString(),
                      },
                      latestBuild: {
                        id: "build-1",
                        status: "SUCCEEDED",
                        outOfDate: true,
                        action: "BUILD",
                        destinationType: "SIMULATOR",
                        destination: {
                          type: "SIMULATOR",
                          id: "SIM-1",
                          name: "iPhone 17 Pro",
                          platform: "iOS Simulator",
                          osVersion: "26.0",
                          state: "Booted",
                        },
                        artifacts: [
                          { id: "app-artifact", kind: "RUNNABLE_APP" },
                        ],
                        createdAt: new Date(0).toISOString(),
                      },
                      tags: [
                        {
                          id: "tag-1",
                          name: "Ready",
                          color: "green",
                          createdAt: new Date(0).toISOString(),
                          updatedAt: new Date(0).toISOString(),
                        },
                      ],
                      activeJob: null,
                      lastCheckedAt: new Date().toISOString(),
                      missingAt: null,
                      createdAt: new Date(0).toISOString(),
                      updatedAt: new Date(0).toISOString(),
                    },
                  ],
                },
              ],
            },
          ],
        },
      } as never);
    });

    afterEach(() => {
      cleanup();
      document.cookie = "worktree-branch-mode=; Max-Age=0; Path=/";
      request.mockReset();
      subscriptions.mockReset();
    });

    if (section === "fetch") {
      test.each([undefined, "app-1"])(
        "offers Bulk Sync after Fetch now and includes worktrees hidden by local filters for %s",
        async (appId) => {
          const response = (await request("query Fixture")) as unknown as {
            worktreeOverview: WorktreeOverview;
          };
          response.worktreeOverview.agents[0]!.agent.capabilities.push(
            "worktree.auto-sync",
          );
          response.worktreeOverview.agents[0]!.codebases[0]!.worktrees[0]!.baseBehind = 3;
          render(<WorktreesPage appId={appId} />);
          await screen.findByText("feature/AIDE-24");
          const fetchButton = screen.getByRole("button", { name: "Fetch now" });
          const bulkButton = screen.getByRole("button", { name: "Bulk Sync" });
          expect(fetchButton.nextElementSibling).toBe(bulkButton);
          expect(bulkButton.nextElementSibling).toBe(
            screen.getByRole("button", { name: "Bulk Merge" }),
          );
          fireEvent.change(
            screen.getByRole("searchbox", { name: "Search worktrees" }),
            {
              target: { value: "does-not-match" },
            },
          );
          expect(screen.getByText("No matching worktrees")).toBeDefined();
          fireEvent.click(bulkButton);
          const sheet = screen.getByRole("dialog", { name: "Bulk Sync" });
          expect(
            within(sheet)
              .getByRole("checkbox", { name: "Select feature/AIDE-24" })
              .getAttribute("data-state"),
          ).toBe("checked");
          expect(
            request.mock.calls.find(([query]) =>
              query.includes("query WorktreeOverview"),
            )?.[0],
          ).toContain("activeSyncBatches");
        },
      );

      test.each([undefined, "app-1"])(
        "shows worktrees and Jira details while GitLab pipelines are blocked for %s",
        async (appId) => {
          const initial = (await request.getMockImplementation()!(
            "fixture",
          )) as { worktreeOverview: WorktreeOverview };
          const gate = Promise.withResolvers<unknown>();
          const source = initial.worktreeOverview.agents[0]!.codebases[0]!;
          request.mockImplementation(async (query, variables) => {
            if (query.includes("query WorktreeEnrichment")) {
              if (variables?.kind === "GITLAB_PIPELINES")
                return gate.promise as never;
              if (variables?.kind === "JIRA")
                return {
                  worktreeEnrichment: {
                    durationMs: 4,
                    warnings: [],
                    updates: [
                      {
                        canonicalOrigin: source.repository.canonicalOrigin,
                        worktree: {
                          ...source.worktrees[0],
                          ticketTitle: "Fresh Jira summary",
                        },
                      },
                    ],
                  },
                } as never;
              return {
                worktreeEnrichment: {
                  durationMs: 2,
                  warnings: [],
                  updates: [],
                },
              } as never;
            }
            return initial as never;
          });
          render(<WorktreesPage appId={appId} />);
          expect(await screen.findByText("feature/AIDE-24")).toBeDefined();
          expect(
            await screen.findByText("AIDE-24 — Fresh Jira summary"),
          ).toBeDefined();
          expect(
            screen.getByTestId("worktree-loading-status").textContent,
          ).toContain("GitLab pipelines");
          const baseQuery = request.mock.calls.find(([query]) =>
            query.includes("query WorktreeOverview"),
          )!;
          expect(baseQuery[0]).toContain("savedOnly: true");
          expect(baseQuery[1]).toEqual({ appId: appId ?? null });
          expect(baseQuery[0].split("gitLabPipelines {")[1]).not.toContain(
            "canRetry",
          );
          await act(async () =>
            gate.resolve({
              worktreeEnrichment: { durationMs: 10, updates: [], warnings: [] },
            }),
          );
          expect(await screen.findByText("Worktrees updated")).toBeDefined();
          expect(
            screen.getByTestId("worktree-loading-status").className,
          ).toContain("h-10");
        },
      );

      test("reads nothing for events in a hidden tab, catches up on return, and leaves unchanged metadata alone", async () => {
        let invalidateOverview!: () => void;
        subscriptions.mockReturnValue({
          subscribe: vi.fn(
            (
              operation: { query: string },
              sink: { next: (value: unknown) => void },
            ) => {
              if (operation.query.includes("subscription WorktreesChanged"))
                invalidateOverview = () => sink.next({ data: {} });
              return vi.fn();
            },
          ),
        } as never);
        const reads = (operation: string) =>
          request.mock.calls.filter(([query]) =>
            String(query).includes(operation),
          ).length;
        const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
        render(<WorktreesPage />);
        await screen.findByText("feature/AIDE-24");
        await waitFor(() => expect(reads("query WorktreeEnrichment")).toBe(4));
        const overviewReads = reads("query WorktreeOverview");

        const visibility = vi
          .spyOn(document, "visibilityState", "get")
          .mockReturnValue("hidden");
        try {
          act(() => {
            invalidateOverview();
            invalidateOverview();
          });
          await act(settle);
          expect(reads("query WorktreeOverview")).toBe(overviewReads);

          visibility.mockReturnValue("visible");
          act(() => {
            document.dispatchEvent(new Event("visibilitychange"));
          });
          await waitFor(() =>
            expect(reads("query WorktreeOverview")).toBe(overviewReads + 1),
          );
        } finally {
          visibility.mockRestore();
        }
        // Nothing about the worktrees changed, so the integrations are not asked again.
        await act(settle);
        expect(reads("query WorktreeEnrichment")).toBe(4);
      });

      test.each([
        { appId: undefined, layout: "cards", clearError: "dismiss" },
        { appId: "app-1", layout: "table", clearError: "retry" },
      ])(
        "retains branch errors through background refreshes in $layout for $appId",
        async ({ appId, layout, clearError }) => {
          let invalidateOverview!: () => void;
          let invalidateInspection!: () => void;
          window.localStorage.setItem("worktrees-layout", layout);
          subscriptions.mockReturnValue({
            subscribe: vi.fn(
              (
                operation: { query: string },
                sink: { next: (value: unknown) => void },
              ) => {
                if (operation.query.includes("subscription WorktreesChanged"))
                  invalidateOverview = () => sink.next({ data: {} });
                if (operation.query.includes("WorktreeInspectionChanged"))
                  invalidateInspection = () =>
                    sink.next({
                      data: {
                        worktreeInspectionChanged: {
                          worktreeId: "worktree-1",
                          headSha: null,
                          hasStagedChanges: null,
                          hasUnstagedChanges: null,
                          rebaseInProgress: null,
                          hasConflicts: null,
                          pushStatus: null,
                        },
                      },
                    });
                return vi.fn();
              },
            ),
          } as never);
          render(<WorktreesPage appId={appId} />);
          await screen.findByText("feature/AIDE-24");
          const original = await request.mock.results[0]!.value;
          const branchError =
            "Your local changes to package.json would be overwritten by checkout. Please commit or stash them before you switch branches.";
          let overviewFails = false;
          let inspectionFails = false;
          let branchFails = true;
          request.mockImplementation(async (query) => {
            if (query.includes("mutation ChangeWorktreeBranch"))
              return { changeWorktreeBranch: { id: "branch-job" } } as never;
            if (query.includes("query WorktreeJob"))
              return {
                agentJob: {
                  status: branchFails ? "FAILED" : "SUCCEEDED",
                  error: branchFails ? branchError : null,
                },
              } as never;
            if (query.includes("query WorktreeOverview") && overviewFails)
              throw new Error("Overview unavailable");
            if (query.includes("mutation InspectWorktree")) {
              if (inspectionFails) throw new Error("Inspection unavailable");
              return {
                inspectWorktree: {
                  changes: [],
                  commits: [],
                  changesTruncated: false,
                  commitsTruncated: false,
                },
              } as never;
            }
            return original as never;
          });
          await act(async () =>
            fireEvent.click(
              screen.getByRole("button", { name: "feature/AIDE-24" }),
            ),
          );
          const changeBranch = async () => {
            fireEvent.pointerDown(
              screen.getByRole("button", { name: "Customize worktree" }),
              { button: 0, ctrlKey: false },
            );
            fireEvent.click(
              await screen.findByRole("menuitem", {
                name: "Change branch to main",
              }),
            );
          };
          await changeBranch();
          await screen.findByText(branchError, undefined, { timeout: 3_000 });
          const branchButton = screen.getByRole("button", {
            name: "feature/AIDE-24",
          });
          const branchAlert = screen
            .getByText(branchError)
            .closest('[role="alert"]');
          if (layout === "cards") {
            expect(branchAlert?.closest('[data-slot="card"]')).toBe(
              branchButton.closest('[data-slot="card"]'),
            );
          } else {
            expect(branchAlert?.closest("tr")).toBe(
              branchButton.closest("tr")?.nextElementSibling,
            );
          }

          inspectionFails = true;
          await act(async () => invalidateInspection());
          expect(screen.getByText("Inspection unavailable")).toBeDefined();
          expect(screen.getByText(branchError)).toBeDefined();
          inspectionFails = false;
          await act(async () => invalidateInspection());
          expect(screen.queryByText("Inspection unavailable")).toBeNull();
          expect(screen.getByText(branchError)).toBeDefined();

          overviewFails = true;
          await act(async () => invalidateOverview());
          expect(screen.getByText(branchError)).toBeDefined();
          expect(screen.getByText("Overview unavailable")).toBeDefined();
          overviewFails = false;
          await act(async () => invalidateOverview());
          expect(screen.queryByText("Overview unavailable")).toBeNull();
          expect(screen.getByText(branchError)).toBeDefined();

          if (clearError === "retry") {
            branchFails = false;
            await changeBranch();
            await waitFor(
              () => expect(screen.queryByText(branchError)).toBeNull(),
              { timeout: 3_000 },
            );
          } else {
            fireEvent.click(
              screen.getByRole("button", { name: "Dismiss error" }),
            );
            expect(screen.queryByText(branchError)).toBeNull();
            await act(async () => invalidateOverview());
            expect(screen.queryByText(branchError)).toBeNull();
          }
        },
      );

      test.each([undefined, "app-1"])(
        "waits for a fresh trailing overview read on the %s page",
        async (appId) => {
          let invalidateOverview!: () => void;
          subscriptions.mockReturnValue({
            subscribe: vi.fn(
              (
                operation: { query: string },
                sink: { next: (value: unknown) => void },
              ) => {
                if (operation.query.includes("subscription WorktreesChanged"))
                  invalidateOverview = () =>
                    sink.next({
                      data: {
                        worktreeOverviewChanged: { codebaseId: "codebase-1" },
                      },
                    });
                return vi.fn();
              },
            ),
          } as never);
          render(<WorktreesPage appId={appId} />);
          await screen.findByText("feature/AIDE-24");
          const original = await request.mock.results[0]!.value;
          const updated = structuredClone(original) as {
            worktreeOverview: WorktreeOverview;
          };
          updated.worktreeOverview.agents[0]!.codebases[0]!.worktrees[0]!.branch =
            "feature/fetched";
          let resolveJobs!: (value: unknown) => void;
          const jobs = new Promise((resolve) => {
            resolveJobs = resolve;
          });
          let resolveOverview!: (value: unknown) => void;
          const finalOverview = new Promise((resolve) => {
            resolveOverview = resolve;
          });
          const staleOverview = Promise.withResolvers<unknown>();
          let completionReads = 0;
          const job = {
            id: "fetch-job-1",
            agentId: "agent-1",
            payload: { codebaseId: "codebase-1" },
            status: "QUEUED",
            error: null,
            result: null,
            updatedAt: new Date(1).toISOString(),
          };
          request.mockImplementation(async (query) => {
            if (query.includes("fetchCodebases"))
              return { fetchCodebases: { jobs: [job], skipped: [] } } as never;
            if (query.includes("agentJobsByIds")) return (await jobs) as never;
            if (query.includes("query WorktreeOverview")) {
              completionReads += 1;
              return (await (completionReads === 1
                ? staleOverview.promise
                : finalOverview)) as never;
            }
            return original as never;
          });

          fireEvent.click(screen.getByRole("button", { name: "Fetch now" }));
          const fetching = await screen.findByRole("button", {
            name: "Fetching…",
          });
          expect(fetching.hasAttribute("disabled")).toBe(true);
          expect(screen.getByText("0 of 1 checkouts processed")).toBeDefined();
          expect(request).toHaveBeenCalledWith(
            expect.stringContaining("fetchCodebases"),
            {
              input: {
                codebaseIds: ["codebase-1"],
                requestId: expect.any(String),
              },
            },
            expect.anything(),
          );
          // A background read already started before the fetch completed. Its
          // cached snapshot must not satisfy the completion refresh.
          act(() => invalidateOverview());
          expect(completionReads).toBe(1);
          await act(async () =>
            resolveJobs({
              agentJobsByIds: [
                {
                  ...job,
                  status: "SUCCEEDED",
                  updatedAt: new Date(2).toISOString(),
                  result: { worktreesRefreshedAt: new Date(2).toISOString() },
                },
              ],
            }),
          );
          const updating = await screen.findByRole("button", {
            name: "Updating page…",
          });
          expect(updating.hasAttribute("disabled")).toBe(true);
          expect(screen.queryByText("Page updated.")).toBeNull();
          await act(async () => staleOverview.resolve(original));
          expect(completionReads).toBe(2);
          expect(screen.queryByText("Page updated.")).toBeNull();
          expect(updating.hasAttribute("disabled")).toBe(true);
          expect(request).toHaveBeenCalledWith(
            expect.stringContaining("query WorktreeOverview"),
            { appId: appId ?? null },
            expect.anything(),
          );

          await act(async () => resolveOverview(updated));
          expect(await screen.findByText("feature/fetched")).toBeDefined();
          expect(await screen.findByText("Page updated.")).toBeDefined();
          expect(
            screen
              .getByRole("button", { name: "Fetch now" })
              .hasAttribute("disabled"),
          ).toBe(false);
          fireEvent.click(
            screen.getByRole("button", { name: "Dismiss fetch results" }),
          );
          expect(screen.queryByText("Fetch finished")).toBeNull();
        },
      );

      test("retains fetch results after a failed page update and retries only the read", async () => {
        render(<WorktreesPage />);
        await screen.findByText("feature/AIDE-24");
        const original = await request.mock.results[0]!.value;
        let failRead = true;
        request.mockImplementation(async (query) => {
          if (query.includes("fetchCodebases"))
            return {
              fetchCodebases: {
                jobs: [
                  {
                    id: "fetch-job-1",
                    agentId: "agent-1",
                    payload: { codebaseId: "codebase-1" },
                    status: "SUCCEEDED",
                    error: null,
                    updatedAt: new Date(2).toISOString(),
                    result: { worktreesRefreshedAt: new Date(2).toISOString() },
                  },
                ],
                skipped: [],
              },
            } as never;
          if (query.includes("query WorktreeOverview") && failRead)
            throw new Error("Overview unavailable");
          return original as never;
        });
        fireEvent.click(screen.getByRole("button", { name: "Fetch now" }));
        expect(await screen.findByText("Page update failed")).toBeDefined();
        expect(screen.queryByText("Page updated.")).toBeNull();
        expect(
          screen.getByText("1 fetched · 0 failed · 0 skipped"),
        ).toBeDefined();
        failRead = false;
        fireEvent.click(
          screen.getByRole("button", { name: "Retry page update" }),
        );
        expect(await screen.findByText("Page updated.")).toBeDefined();
        expect(
          request.mock.calls.filter(([query]) =>
            query.includes("fetchCodebases"),
          ),
        ).toHaveLength(1);
      });
    }

    if (section === "cards") {
      test("updates Android build availability when the first configuration is saved or the last is deleted", async () => {
        const response = (await request("query Fixture")) as unknown as {
          worktreeOverview: WorktreeOverview;
        };
        const { agent, codebases } = response.worktreeOverview.agents[0]!;
        const group = codebases[0]!;
        agent.capabilities.push("android.build.run");
        group.androidProjectEnabled = true;
        group.androidBuildConfigured = false;
        group.worktrees[0]!.latestBuild = null;

        let settingsSink: { next: (value: unknown) => void } | undefined;
        subscriptions.mockReturnValue({
          subscribe: vi.fn(
            (
              operation: { query: string },
              sink: { next: (value: unknown) => void },
            ) => {
              if (operation.query.includes("WorktreeRepositorySettingsChanged"))
                settingsSink = sink;
              return vi.fn();
            },
          ),
        } as never);
        request.mockImplementation(async (query) => {
          if (query.includes("query AndroidAppProject")) {
            return {
              androidAppProject: {
                id: "project-1",
                androidConfigurations: [
                  {
                    id: "android-config-1",
                    name: "Android QA",
                    projectPath: "android",
                    module: ":app",
                    variant: "qaDebug",
                  },
                ],
              },
            } as never;
          }
          return structuredClone(response) as never;
        });

        const buildButton = () => screen.getByRole("button", { name: "Build" });
        const changeSettings = (configured: boolean) => {
          group.androidBuildConfigured = configured;
          settingsSink!.next({
            data: {
              codebaseOverviewChanged: {
                codebaseId: null,
                repositoryId: group.repository.id,
              },
            },
          });
        };
        render(<WorktreesPage />);
        expect(
          (await screen.findByRole("button", { name: "Build" })).getAttribute(
            "aria-disabled",
          ),
        ).toBe("true");
        fireEvent.click(buildButton());
        expect(
          (
            await screen.findByRole("link", { name: /configure builds/i })
          ).getAttribute("href"),
        ).toBe(
          "/dashboard/codebases/repositories/repository-1?tab=android-app",
        );

        changeSettings(true);
        await waitFor(() =>
          expect(buildButton().getAttribute("aria-disabled")).toBeNull(),
        );
        fireEvent.click(buildButton());
        expect(
          await screen.findByRole("dialog", { name: "Start Android build" }),
        ).toBeDefined();
        expect(await screen.findByText("Android QA")).toBeDefined();
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

        changeSettings(false);
        await waitFor(() =>
          expect(buildButton().getAttribute("aria-disabled")).toBe("true"),
        );
      });

      test("links to Android setup when the worktree agent lacks build tooling", async () => {
        const response = (await request("query Fixture")) as unknown as {
          worktreeOverview: WorktreeOverview;
        };
        const { agent, codebases } = response.worktreeOverview.agents[0]!;
        const group = codebases[0]!;
        agent.capabilities.push("ios.build.run");
        group.iosBuildConfigured = false;
        group.androidProjectEnabled = true;
        group.androidBuildConfigured = true;
        group.worktrees[0]!.latestBuild = null;

        render(<WorktreesPage />);
        const button = await screen.findByRole("button", { name: "Build" });
        expect(button.getAttribute("aria-disabled")).toBe("true");
        expect(button.getAttribute("title")).toContain(
          "Android SDK Build Tools",
        );
        fireEvent.click(button);
        expect(
          (
            await screen.findByRole("link", { name: /configure builds/i })
          ).getAttribute("href"),
        ).toBe(
          "/dashboard/codebases/repositories/repository-1?tab=android-app",
        );
      });

      test.each(
        ["cards", "table"].flatMap((layout) =>
          ["agent", "repository"].map((groupBy) => ({ layout, groupBy })),
        ),
      )(
        "keeps subgroup order through branch changes in $layout grouped by $groupBy",
        async ({ layout, groupBy }) => {
          window.localStorage.setItem("worktrees-layout", layout);
          window.localStorage.setItem("worktrees-group-by", groupBy);
          const response = (await request("query Fixture")) as unknown as {
            worktreeOverview: WorktreeOverview;
          };
          const firstAgent = response.worktreeOverview.agents[0]!;
          const firstGroup = firstAgent.codebases[0]!;
          const source = firstGroup.worktrees[0]!;
          const makeWorktree = (
            id: string,
            codebaseId: string,
            branch: string,
            isDefaultBranch: boolean,
          ): Worktree => ({
            ...source,
            id,
            codebaseId,
            folder: `/workspaces/${id}`,
            relativePath: id,
            primary: false,
            branch,
            isDefaultBranch,
            ticketKey: null,
            ticketTitle: null,
            ticketStatus: null,
            pullRequest: null,
            latestBuild: null,
            tags: [],
          });
          firstAgent.agent.name = "Server-5";
          firstGroup.repository.name = "universal-search";
          firstGroup.worktrees = [
            makeWorktree("default-first", firstGroup.codebase.id, "main", true),
            makeWorktree(
              "feature-first",
              firstGroup.codebase.id,
              "feature/first",
              false,
            ),
          ];
          const secondGroup = structuredClone(firstGroup);
          secondGroup.codebase.id = "codebase-2";
          secondGroup.codebase.folder = "/workspaces/second";
          secondGroup.worktrees = [
            makeWorktree(
              "default-second",
              secondGroup.codebase.id,
              "main",
              true,
            ),
            makeWorktree(
              "feature-second",
              secondGroup.codebase.id,
              "feature/second",
              false,
            ),
          ];
          if (groupBy === "agent") {
            secondGroup.repository.id = "repository-2";
            secondGroup.repository.name = "universal-search-ios";
            firstAgent.codebases.push(secondGroup);
          } else {
            const secondAgent = structuredClone(firstAgent);
            secondAgent.agent.id = "agent-2";
            secondAgent.agent.name = "Server-6";
            secondAgent.codebases = [secondGroup];
            response.worktreeOverview.agents.push(secondAgent);
          }
          render(<WorktreesPage />);
          await screen.findByRole("button", { name: "feature/first" });
          const subgroupNames =
            groupBy === "agent"
              ? ["universal-search", "universal-search-ios"]
              : ["Server-5", "Server-6"];
          const subgroupSections = screen
            .getAllByRole("heading", { level: 3 })
            .map((heading) => heading.closest("section")!);
          const assertOrder = (firstBranches: string[]) => {
            const headings = screen.getAllByRole("heading", { level: 3 });
            expect(headings.map((heading) => heading.textContent)).toEqual(
              subgroupNames,
            );
            headings.forEach((heading, index) => {
              expect(heading.closest("section")).toBe(subgroupSections[index]);
              const branches = within(heading.closest("section")!)
                .getAllByRole("button", { name: /^(main|feature\/)/ })
                .map((button) => button.textContent);
              expect(branches).toEqual(
                index === 0 ? firstBranches : ["feature/second", "main"],
              );
            });
          };
          assertOrder(["feature/first", "main"]);

          const changingWorktree = firstGroup.worktrees[0]!;
          Object.assign(changingWorktree, {
            branch: "feature/changed",
            isDefaultBranch: false,
          });
          fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
          await waitFor(() =>
            assertOrder(["feature/changed", "feature/first"]),
          );

          Object.assign(changingWorktree, {
            branch: "main",
            isDefaultBranch: true,
          });
          fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
          await waitFor(() => assertOrder(["feature/first", "main"]));
        },
      );

      test.each(["cards", "table"])(
        "marks default branches and uses gray only without an explicit color in %s",
        async (layout) => {
          const response = (await request("query Fixture")) as unknown as {
            worktreeOverview: WorktreeOverview;
          };
          const worktree =
            response.worktreeOverview.agents[0]!.codebases[0]!.worktrees[0]!;
          Object.assign(worktree, {
            isDefaultBranch: true,
            highlightColor: null,
          });
          request.mockResolvedValue(response);
          window.localStorage.setItem("worktrees-layout", layout);
          render(<WorktreesPage />);
          const badge = await screen.findByText("Default branch");
          const surface = () =>
            badge.closest(layout === "cards" ? '[data-slot="card"]' : "tr")!;
          expect(surface().className).toContain("bg-slate-500/10");
          worktree.highlightColor = "blue";
          fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
          await waitFor(() =>
            expect(surface().className).toContain("bg-blue-500/10"),
          );
          expect(surface().className).not.toContain("bg-slate-500/10");
          Object.assign(worktree, {
            isDefaultBranch: false,
            highlightColor: null,
          });
          fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
          await waitFor(() =>
            expect(screen.queryByText("Default branch")).toBeNull(),
          );
        },
      );

      test.each(
        ["cards", "table"].flatMap((layout) =>
          [1, 2].map((count) => ({ layout, count })),
        ),
      )(
        "updates $count command operations through cancellation events in $layout",
        async ({ layout, count }) => {
          const response = (await request("query Fixture")) as unknown as {
            worktreeOverview: WorktreeOverview;
          };
          const worktree =
            response.worktreeOverview.agents[0]!.codebases[0]!.worktrees[0]!;
          const jobs = Array.from({ length: count }, (_, index) => ({
            id: `command-job-${index}`,
            agentId: "agent-1",
            kind: "command.run",
            commandName: index === 0 ? "Run dev" : "Run tests",
            payload: {},
            status: "RUNNING" as const,
            result: null,
            error: null,
            timeoutSeconds: 0,
            createdAt: new Date(0).toISOString(),
            startedAt: new Date(0).toISOString(),
            finishedAt: null,
            updatedAt: new Date(0).toISOString(),
          }));
          worktree.activeJobs = jobs;
          request.mockImplementation(async (query, variables) => {
            if (query.includes("CommandTargetSummaries")) {
              const { targets } = variables as {
                targets: { resourceKind: string; resourceId: string }[];
              };
              return {
                commandTargetSummaries: targets.map((target) => ({
                  ...target,
                  commands: [],
                  activeRuns: [],
                  recentRuns: [],
                })),
              } as never;
            }
            return structuredClone(response) as never;
          });
          let invalidateOverview!: () => void;
          subscriptions.mockReturnValue({
            subscribe: vi.fn(
              (
                operation: { query: string },
                sink: { next: (value: unknown) => void },
              ) => {
                if (operation.query.includes("subscription WorktreesChanged"))
                  invalidateOverview = () =>
                    sink.next({
                      data: {
                        worktreeOverviewChanged: {
                          worktreeId: "worktree-1",
                          codebaseId: "codebase-1",
                        },
                      },
                    });
                return vi.fn();
              },
            ),
          } as never);
          window.localStorage.setItem("worktrees-layout", layout);
          render(<WorktreesPage />);
          await screen.findByText("feature/AIDE-24");
          if (count > 1) {
            fireEvent.click(
              screen.getByRole("button", { name: "2 operations" }),
            );
            await screen.findByRole("dialog", { name: "Active operations" });
          }
          expect(
            screen.getByRole("link", {
              name:
                count === 1 ? "Command: Run dev" : "Command: Run dev Running",
            }),
          ).toBeDefined();

          worktree.activeJobs = [
            { ...jobs[0]!, status: "CANCELLING" },
            ...jobs.slice(1),
          ];
          await act(async () => invalidateOverview());
          expect(
            await screen.findByRole("link", {
              name: "Command: Run dev Cancelling",
            }),
          ).toBeDefined();

          worktree.activeJobs = jobs.slice(1);
          await act(async () => invalidateOverview());
          await waitFor(() =>
            expect(
              screen.queryByRole("link", { name: /Command: Run dev/ }),
            ).toBeNull(),
          );
          expect(
            screen.queryByRole("dialog", { name: "Active operations" }),
          ).toBeNull();
          if (count > 1)
            expect(
              screen.getByRole("link", { name: "Command: Run tests" }),
            ).toBeDefined();
          expect(navigation.push).not.toHaveBeenCalled();
        },
      );

      test.each(
        ["cards", "table"].flatMap((layout) =>
          [0, 1, 2, 8].map((count) => ({ layout, count })),
        ),
      )(
        "shows $count active operations in $layout without navigating the worktree",
        async ({ layout, count }) => {
          const response = (await request("query Fixture")) as unknown as {
            worktreeOverview: WorktreeOverview;
          };
          const worktree =
            response.worktreeOverview.agents[0]!.codebases[0]!.worktrees[0]!;
          worktree.activeJobs = Array.from({ length: count }, (_, index) => ({
            id: `active-command-${index}`,
            agentId: "agent-1",
            kind: "command.run",
            commandName: `Task ${index + 1}`,
            payload: {},
            status: "RUNNING" as const,
            result: null,
            error: null,
            timeoutSeconds: 0,
            createdAt: new Date(0).toISOString(),
            startedAt: new Date(0).toISOString(),
            finishedAt: null,
            updatedAt: new Date(0).toISOString(),
          }));
          request.mockResolvedValue(response);
          window.localStorage.setItem("worktrees-layout", layout);

          render(<WorktreesPage />);
          await screen.findByText("feature/AIDE-24");

          if (count < 2) {
            expect(
              screen.queryByRole("button", { name: /^\d+ operations$/ }),
            ).toBeNull();
            const link = screen.queryByRole("link", {
              name: "Command: Task 1",
            });
            if (count === 0) expect(link).toBeNull();
            else
              expect(link?.getAttribute("href")).toBe(
                "/dashboard/jobs/active-command-0",
              );
            return;
          }

          expect(
            screen.queryByRole("link", { name: "Command: Task 1 Running" }),
          ).toBeNull();
          fireEvent.click(
            screen.getByRole("button", { name: `${count} operations` }),
          );
          const popover = await screen.findByRole("dialog", {
            name: "Active operations",
          });
          expect(within(popover).getAllByRole("link")).toHaveLength(count);
          for (let index = 0; index < count; index++) {
            expect(
              within(popover)
                .getByRole("link", {
                  name: `Command: Task ${index + 1} Running`,
                })
                .getAttribute("href"),
            ).toBe(`/dashboard/jobs/active-command-${index}`);
          }
          fireEvent.click(popover);
          expect(navigation.push).not.toHaveBeenCalled();
        },
      );

      test.each(["cards", "table"])(
        "keeps an active conflict quick action visible after the rebase in %s",
        async (layout) => {
          const response = (await request("query Fixture")) as unknown as {
            worktreeOverview: WorktreeOverview;
          };
          const group = response.worktreeOverview.agents[0]!.codebases[0]!;
          group.worktrees[0]!.hasConflicts = false;
          group.worktrees[0]!.rebaseInProgress = false;
          group.mergeConflictQuickActions = [
            {
              id: "resolve-conflicts",
              name: "Resolve conflicts",
              description: "Resolve the rebase conflicts",
              quickActionIconKey: "git-merge",
              quickActionButtonVariant: "secondary",
            },
            {
              id: "other-resolution",
              name: "Other resolution",
              description: "Another conflict workflow",
              quickActionIconKey: "git-merge",
              quickActionButtonVariant: "secondary",
            },
          ];
          request.mockImplementation(async (query, variables) => {
            if (query.includes("WorkflowTargetSummaries")) {
              const { targets } = variables as {
                targets: { resourceKind: string; resourceId: string }[];
              };
              return {
                workflowTargetSummaries: targets.map((target) => ({
                  ...target,
                  activeRuns: [
                    {
                      id: "run-resolve-conflicts",
                      workflowId: "resolve-conflicts",
                      displayNumber: 1,
                      status: "RUNNING",
                    },
                  ],
                })),
              } as never;
            }
            if (query.includes("CommandTargetSummaries")) {
              const { targets } = variables as {
                targets: { resourceKind: string; resourceId: string }[];
              };
              return {
                commandTargetSummaries: targets.map((target) => ({
                  ...target,
                  commands: [],
                  activeRuns: [],
                  recentRuns: [],
                })),
              } as never;
            }
            return response as never;
          });
          window.localStorage.setItem("worktrees-layout", layout);

          render(<WorktreesPage />);

          const spinnerButton = await screen.findByRole("button", {
            name: "Manage running Resolve conflicts",
          });
          const action = screen.getByRole("button", {
            name: "Resolve conflicts",
          });
          expect(
            spinnerButton.querySelector('[data-slot="spinner"]'),
          ).not.toBeNull();
          expect(spinnerButton.parentElement).toBe(action.parentElement);
          expect(
            screen.queryByRole("button", { name: "Other resolution" }),
          ).toBeNull();
          expect(screen.queryByText("Rebase paused")).toBeNull();
          expect(
            screen.queryByRole("button", { name: "Cancel rebase" }),
          ).toBeNull();
        },
      );

      test.each([
        ["QUEUED", "Queued"],
        ["PREPARING", "Preparing"],
        ["RUNNING", "Running"],
        ["SUCCEEDED", "Succeeded"],
        ["FAILED", "Failed"],
        ["CANCELLED", "Canceled"],
      ] as const)(
        "links the %s build badge to build details",
        async (status, label) => {
          const response = (await request("query Fixture")) as unknown as {
            worktreeOverview: WorktreeOverview;
          };
          const build =
            response.worktreeOverview.agents[0]!.codebases[0]!.worktrees[0]!
              .latestBuild!;
          build.status = status;
          request.mockClear();

          render(<WorktreesPage />);
          const badge = await screen.findByRole("link", { name: label });
          expect(badge.getAttribute("href")).toBe("/dashboard/builds/build-1");
          fireEvent.click(badge, { button: 0 });
          expect(navigation.push).not.toHaveBeenCalled();
          const row = screen.getByText("Latest build").parentElement!;
          expect(
            within(row).getByRole("button", { name: "Build" }),
          ).toBeDefined();
        },
      );

      test("offers Run for the latest signed APK", async () => {
        const response = (await request("query Fixture")) as unknown as {
          worktreeOverview: WorktreeOverview;
        };
        const build =
          response.worktreeOverview.agents[0]!.codebases[0]!.worktrees[0]!
            .latestBuild!;
        build.artifacts = [
          {
            id: "apk-artifact",
            kind: "APK",
            checksum: "sha256:artifact",
            metadata: { signed: true, applicationId: "com.example.app" },
          },
        ];
        render(<WorktreesPage />);

        const row = (await screen.findByText("Latest build")).parentElement!;
        expect(within(row).getByRole("button", { name: "Run" })).toBeDefined();
      });

      test.each(["GITHUB", "GITLAB"] as const)(
        "distinguishes required and requested %s reviews",
        async (provider) => {
          window.localStorage.setItem("worktrees-layout", "table");
          const response = (await request("query Fixture")) as unknown as {
            worktreeOverview: WorktreeOverview;
          };
          const worktree =
            response.worktreeOverview.agents[0]!.codebases[0]!.worktrees[0]!;
          const pullRequest = worktree.pullRequest!;
          if (provider === "GITLAB") {
            worktree.pullRequest = null;
            worktree.sourceControlRequest = {
              provider,
              id: "merge-request-24",
              number: 24,
              title: "Change",
              url: "https://gitlab.com/acme/repo/-/merge_requests/24",
              isDraft: false,
              headRefName: worktree.branch!,
              headRefOid: "abc",
              createdAt: new Date(0).toISOString(),
              projectId: "project-1",
              state: "OPENED",
              approvalState: "REVIEW_REQUIRED",
              reviewers: [],
            };
          } else {
            pullRequest.reviewDecision = "REVIEW_REQUIRED";
            pullRequest.requestedReviewerCount = 0;
          }
          request.mockClear();
          render(<WorktreesPage />);
          expect(await screen.findByText("Review required")).toBeDefined();

          cleanup();
          if (provider === "GITHUB") pullRequest.requestedReviewerCount = 1;
          else worktree.sourceControlRequest!.reviewers = [{ id: "alice" }];
          render(<WorktreesPage />);
          expect(await screen.findByText("Review requested")).toBeDefined();
          expect(screen.queryByText("Review required")).toBeNull();

          for (const [state, label] of [
            ["APPROVED", "Approved"],
            ["CHANGES_REQUESTED", "Changes requested"],
          ] as const) {
            cleanup();
            if (provider === "GITHUB") pullRequest.reviewDecision = state;
            else worktree.sourceControlRequest!.approvalState = state;
            render(<WorktreesPage />);
            expect(await screen.findByText(label)).toBeDefined();
            expect(screen.queryByText("Review requested")).toBeNull();
          }
        },
      );

      test("moves default branch actions into More and restores a feature card after branch changes", async () => {
        const response = (await request("query Fixture")) as unknown as {
          worktreeOverview: WorktreeOverview;
        };
        const worktree =
          response.worktreeOverview.agents[0]!.codebases[0]!.worktrees[0]!;
        Object.assign(worktree, {
          branch: "release/1",
          upstream: "origin/release/1",
          isDefaultBranch: true,
          baseBehind: 4,
          defaultBranchUpdateEnabled: true,
          defaultBranchUpdatePaused: true,
          hasUnstagedChanges: true,
        });
        request.mockClear();
        render(<WorktreesPage />);
        const freshness = await screen.findByText("4 commits behind base");
        expect(freshness.className).not.toContain("amber");
        expect(screen.getByText("Keep up to date paused")).toBeDefined();
        expect(screen.queryByText("Pull request")).toBeNull();
        expect(screen.queryByRole("button", { name: "PR #17" })).toBeNull();
        for (const name of [
          "Sync",
          "Rebase",
          "Push",
          "Auto Sync",
          "Auto Merge",
        ])
          expect(screen.queryByRole("button", { name })).toBeNull();
        fireEvent.pointerDown(screen.getByRole("button", { name: "More" }), {
          button: 0,
          ctrlKey: false,
        });
        for (const name of ["Sync", "Rebase", "Push"])
          expect(await screen.findByRole("menuitem", { name })).toBeDefined();
        fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
        Object.assign(worktree, {
          branch: "feature/AIDE-25",
          upstream: "origin/feature/AIDE-25",
          isDefaultBranch: false,
          defaultBranchUpdateEnabled: false,
          defaultBranchUpdatePaused: false,
        });
        fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
        await screen.findByRole("button", { name: "feature/AIDE-25" });
        expect(screen.getByRole("button", { name: "Sync" })).toBeDefined();
        expect(screen.getByRole("button", { name: "Rebase" })).toBeDefined();
        expect(screen.getByRole("button", { name: "Push" })).toBeDefined();
        expect(screen.queryByText("Keep up to date paused")).toBeNull();
        expect(screen.getByText("Pull request")).toBeDefined();
        expect(screen.getByRole("button", { name: "PR #17" })).toBeDefined();
        expect(screen.getByRole("link", { name: "Comments: 0" })).toBeDefined();

        Object.assign(worktree, {
          branch: "release/1",
          isDefaultBranch: true,
        });
        fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
        await screen.findByRole("button", { name: "release/1" });
        expect(screen.queryByText("Pull request")).toBeNull();
        expect(screen.queryByRole("button", { name: "PR #17" })).toBeNull();
      });

      test("renders the primary worktree card with Jira and tag metadata", async () => {
        render(<WorktreesPage />);
        expect(await screen.findByText("feature/AIDE-24")).toBeDefined();
        expect(screen.getByText("AIDE-24 — Add worktrees page")).toBeDefined();
        expect(
          screen.getByText("In Progress").closest('[data-slot="badge"]'),
        ).not.toBeNull();
        expect(screen.queryByText("Primary")).toBeNull();
        expect(screen.getByText("Ready")).toBeDefined();
        expect(
          screen.getByText("Ready").closest('[data-slot="badge"]')?.className,
        ).toContain("dark:text-green-300");
        expect(screen.getByText("repo")).toBeDefined();
        expect(screen.queryByText(".")).toBeNull();
        expect(screen.getByText("Yes").className).toContain(
          "dark:text-emerald-300",
        );
        expect(
          screen.getByRole("button", { name: "Commits: 1" }),
        ).toBeDefined();
        expect(screen.getByText("Pull request")).toBeDefined();
        expect(screen.getByRole("button", { name: "PR #17" })).toBeDefined();
        expect(screen.getByText("In sync")).toBeDefined();
        expect(screen.getByText("Latest build")).toBeDefined();
        const latestBuildRow = screen.getByText("Latest build").parentElement!;
        expect(screen.getByText("Succeeded")).toBeDefined();
        expect(screen.getByText("Out of date")).toBeDefined();
        expect(screen.getByRole("button", { name: "Run" })).toBeDefined();
        expect(
          within(latestBuildRow).queryByRole("button", { name: "Rebuild" }),
        ).toBeNull();
        fireEvent.pointerDown(
          within(latestBuildRow).getByRole("button", { name: "Build" }),
          { button: 0, ctrlKey: false },
        );
        expect(
          (
            await screen.findByRole("menuitem", { name: "View build" })
          ).getAttribute("href"),
        ).toBe("/dashboard/builds/build-1");
        request.mockResolvedValueOnce({
          rebuildBuild: { id: "build-rebuilt", status: "QUEUED" },
        } as never);
        fireEvent.click(screen.getByRole("menuitem", { name: "Rebuild" }));
        await waitFor(() =>
          expect(request).toHaveBeenCalledWith(
            expect.stringContaining("mutation RebuildBuild"),
            { id: "build-1", requestId: expect.any(String) },
          ),
        );
        expect(
          (screen.getByRole("button", { name: "Sync" }) as HTMLButtonElement)
            .disabled,
        ).toBe(true);
        // Lock clearing, stash, and stage live behind the row's overflow menu.
        fireEvent.pointerDown(screen.getByRole("button", { name: "More" }), {
          button: 0,
          ctrlKey: false,
        });
        expect(
          (
            await screen.findByRole("menuitem", { name: "Clear lock" })
          ).hasAttribute("data-disabled"),
        ).toBe(false);
        for (const name of ["Stash all", "Stage all"]) {
          expect(
            (await screen.findByRole("menuitem", { name })).hasAttribute(
              "data-disabled",
            ),
          ).toBe(true);
        }
        fireEvent.keyDown(document.activeElement ?? document.body, {
          key: "Escape",
        });
        const card = screen
          .getByRole("button", { name: "feature/AIDE-24" })
          .closest('[data-slot="card"]');
        expect(
          card?.querySelector('[data-slot="card-header"]')?.className,
        ).toContain("@md/card-header:grid-cols-[minmax(0,1fr)_auto]!");
        expect(
          card?.querySelector('[data-slot="card-action"]')?.className,
        ).toContain("@md/card-header:col-start-2");
      });

      test("global focus locks the agent filter and restores saved app-specific choices", async () => {
        const original = request.getMockImplementation()!;
        request.mockImplementation(async (...args) => {
          if (args[0].includes("query ActiveAgentOptions"))
            return {
              agents: [
                {
                  id: "agent-without-worktrees",
                  name: "Empty agent",
                  hostname: "empty.local",
                  connectionStatus: "OFFLINE",
                },
              ],
            } as never;
          return original(...args);
        });
        window.localStorage.setItem(
          "worktrees-filters:app-1",
          JSON.stringify({ agentId: "agent-1" }),
        );
        window.localStorage.setItem(
          "worktrees-filters",
          JSON.stringify({ agentId: "__all__" }),
        );
        render(
          <ActiveAgentProvider userId="worktree-test">
            <WorktreeFocusControls />
            <WorktreesPage appId="app-1" />
          </ActiveAgentProvider>,
        );
        await screen.findByText("feature/AIDE-24");
        const selector = screen.getByRole("combobox", {
          name: "Filter by agent",
        });
        fireEvent.click(screen.getByText("Focus empty agent"));
        expect(selector.hasAttribute("disabled")).toBe(true);
        expect(selector.textContent).toContain("Empty agent");
        expect(await screen.findByText("No matching worktrees")).toBeDefined();
        expect(
          JSON.parse(window.localStorage.getItem("worktrees-filters:app-1")!)
            .agentId,
        ).toBe("agent-1");
        expect(
          JSON.parse(window.localStorage.getItem("worktrees-filters")!).agentId,
        ).toBe("__all__");
        fireEvent.click(screen.getByText("Clear focus"));
        expect(selector.hasAttribute("disabled")).toBe(false);
        expect(selector.textContent).toContain("Studio Mac");
        expect(await screen.findByText("feature/AIDE-24")).toBeDefined();
      });

      test("searches worktrees and provides shadcn agent and repository filters", async () => {
        render(<WorktreesPage />);
        await screen.findByText("feature/AIDE-24");

        const search = screen.getByRole("searchbox", {
          name: "Search worktrees",
        });
        const agentFilter = screen.getByRole("combobox", {
          name: "Filter by agent",
        });
        const repositoryFilter = screen.getByRole("combobox", {
          name: "Filter by repository",
        });

        fireEvent.change(search, { target: { value: "Add worktrees page" } });
        expect(screen.getByText("feature/AIDE-24")).toBeDefined();
        fireEvent.change(search, { target: { value: "missing branch" } });
        expect(await screen.findByText("No matching worktrees")).toBeDefined();
        fireEvent.change(search, { target: { value: "" } });

        fireEvent.click(agentFilter);
        fireEvent.change(
          screen.getByRole("combobox", { name: "Search agents…" }),
          { target: { value: "Studio" } },
        );
        fireEvent.click(
          await screen.findByRole("option", { name: "Studio Mac" }),
        );
        expect(screen.getByText("feature/AIDE-24")).toBeDefined();

        fireEvent.click(repositoryFilter);
        fireEvent.change(
          screen.getByRole("combobox", { name: "Search repositories…" }),
          { target: { value: "Codex" } },
        );
        fireEvent.click(await screen.findByRole("option", { name: "Codex" }));
        expect(screen.getByText("feature/AIDE-24")).toBeDefined();
      });

      test("opens details from summary surfaces while the branch keeps inline expansion", async () => {
        render(<WorktreesPage />);
        const branchButton = await screen.findByRole("button", {
          name: "feature/AIDE-24",
        });
        const card = branchButton.closest('[data-slot="card"]');
        expect(card?.className).toContain("hover:bg-blue-500/20");
        expect(card?.className).toContain("hover:border-blue-500/50");
        expect(branchButton.getAttribute("aria-expanded")).toBe("false");
        expect(
          screen.queryByRole("link", {
            name: "Open details for feature/AIDE-24",
          }),
        ).toBeNull();

        fireEvent.click(branchButton);
        expect(branchButton.getAttribute("aria-expanded")).toBe("true");
        expect(navigation.push).not.toHaveBeenCalled();

        fireEvent.click(screen.getByText("Path"));
        expect(navigation.push).toHaveBeenCalledWith(
          "/dashboard/worktrees/worktree-1",
        );

        navigation.push.mockClear();
        fireEvent.click(screen.getByRole("radio", { name: "Table layout" }));
        const tableBranch = screen.getByRole("button", {
          name: "feature/AIDE-24",
        });
        const row = tableBranch.closest("tr");
        const tableDetailsLink = screen.getByRole("link", {
          name: "Open details for feature/AIDE-24",
        });
        expect(row).not.toBeNull();
        expect(row?.className).toContain("hover:bg-blue-500/20");
        expect(tableDetailsLink.getAttribute("href")).toBe(
          "/dashboard/worktrees/worktree-1",
        );
        tableDetailsLink.focus();
        expect(document.activeElement).toBe(tableDetailsLink);
        fireEvent.click(row!);
        expect(navigation.push).toHaveBeenCalledWith(
          "/dashboard/worktrees/worktree-1",
        );

        navigation.push.mockClear();
        fireEvent.click(
          screen.getByRole("button", { name: "Customize worktree" }),
        );
        expect(navigation.push).not.toHaveBeenCalled();
      });

      test("uses compact menu labels and the expanded bright color palette", async () => {
        render(<WorktreesPage />);
        await screen.findByText("feature/AIDE-24");

        const tagsTrigger = screen.getByRole("button", {
          name: "Tags: feature/AIDE-24",
        });
        expect(tagsTrigger.getAttribute("data-variant")).toBe("ghost");
        expect(tagsTrigger.className).toContain("focus-visible:ring");
        fireEvent.pointerDown(tagsTrigger, { button: 0, ctrlKey: false });
        await waitFor(() =>
          expect(
            document.querySelector('[data-slot="dropdown-menu-content"]'),
          ).toBeTruthy(),
        );

        const menu = document.querySelector(
          '[data-slot="dropdown-menu-content"]',
        )!;
        expect(menu.getAttribute("data-align")).toBe("start");
        const labels = menu.querySelectorAll(
          '[data-slot="dropdown-menu-label"]',
        );
        expect(labels).toHaveLength(2);
        for (const label of labels) {
          expect(label.className).toContain("items-center");
          expect(label.querySelector("svg")?.getAttribute("class")).toContain(
            "size-3",
          );
        }
        expect(
          menu.querySelector(
            '[data-slot="toggle-group-item"][aria-label="fuchsia"]',
          ),
        ).toBeTruthy();
        expect(
          menu.querySelector(
            '[data-slot="toggle-group-item"][aria-label="fuchsia"]',
          )?.className,
        ).toContain("bg-fuchsia-500");
      });

      test("links to the worktree codebase and repository from its menu", async () => {
        render(<WorktreesPage />);
        await screen.findByText("feature/AIDE-24");
        const overviewResponse = (await request.mock.results[0]?.value) as {
          worktreeOverview: WorktreeOverview;
        };

        fireEvent.pointerDown(
          screen.getByRole("button", { name: "Customize worktree" }),
          { button: 0, ctrlKey: false },
        );

        const codebaseLink = await screen.findByRole("menuitem", {
          name: "View codebase",
        });
        const repositoryLink = screen.getByRole("menuitem", {
          name: "View repository",
        });
        expect(codebaseLink.getAttribute("href")).toBe(
          "/dashboard/codebases/codebase-1",
        );
        expect(repositoryLink.getAttribute("href")).toBe(
          "/dashboard/codebases/repositories/repository-1",
        );
        const refreshItem = screen.getByRole("menuitem", {
          name: "Refresh pull request",
        });

        const menuItems = screen.getAllByRole("menuitem");
        expect(
          menuItems.slice(0, 10).map((item) => item.textContent?.trim()),
        ).toEqual([
          "Copy path",
          "Copy branch name",
          "Rename branch",
          "Change branch",
          "Change branch to main",
          "Commit",
          "Open in VS Code",
          "View codebase",
          "View repository",
          "Refresh pull request",
        ]);

        request.mockResolvedValueOnce({
          refreshWorktreePullRequest:
            overviewResponse.worktreeOverview.agents[0]!.codebases[0]!
              .worktrees[0]!,
        } as never);
        fireEvent.click(refreshItem);
        await waitFor(() =>
          expect(request).toHaveBeenCalledWith(
            expect.stringContaining("mutation RefreshWorktreePullRequest"),
            { id: "worktree-1" },
          ),
        );
      });

      test("refreshes the merge action and clears a PR that is no longer linked", async () => {
        const response = await request<{ worktreeOverview: WorktreeOverview }>(
          "query Fixture",
        );
        const worktree =
          response.worktreeOverview.agents[0]!.codebases[0]!.worktrees[0]!;
        const pullRequest = worktree.pullRequest!;
        Object.assign(pullRequest, {
          state: "OPEN",
          isDraft: false,
          headRefName: worktree.branch,
          mergeable: "MERGEABLE",
          mergeStateStatus: "BLOCKED",
        });
        render(<WorktreesPage />);
        await screen.findByText("feature/AIDE-24");
        expect(screen.queryByRole("button", { name: "Merge" })).toBeNull();

        const refresh = async (next: Worktree) => {
          fireEvent.pointerDown(
            screen.getByRole("button", { name: "Customize worktree" }),
            { button: 0, ctrlKey: false },
          );
          const item = await screen.findByRole("menuitem", {
            name: "Refresh pull request",
          });
          request.mockResolvedValueOnce({
            refreshWorktreePullRequest: next,
          } as never);
          fireEvent.click(item);
        };
        await refresh({
          ...worktree,
          pullRequest: { ...pullRequest, mergeStateStatus: "CLEAN" },
        });
        expect(
          await screen.findByRole("button", { name: "Merge" }),
        ).toBeDefined();

        await refresh({
          ...worktree,
          pullRequest: null,
          sourceControlRequest: null,
        });
        await waitFor(() =>
          expect(screen.queryByRole("button", { name: "Merge" })).toBeNull(),
        );
      });

      test("runs a custom command in the worktree whose More menu was opened", async () => {
        const fixture = await request<{ worktreeOverview: WorktreeOverview }>(
          "query Fixture",
        );
        const agentGroup = fixture.worktreeOverview.agents[0]!;
        agentGroup.agent.capabilities.push("command.run");
        const group = agentGroup.codebases[0]!;
        group.worktrees.push({
          ...group.worktrees[0]!,
          id: "worktree-2",
          branch: "feature/custom-command",
          folder: "/workspaces/custom-command",
          primary: false,
        });
        const launch = vi
          .fn()
          .mockRejectedValueOnce(new Error("Could not start command"))
          .mockResolvedValue({ startCustomCommandRun: { id: "custom-run" } });
        request.mockImplementation(async (query, variables) =>
          query.includes("mutation StartCustomCommand")
            ? launch(variables)
            : (fixture as never),
        );

        render(<WorktreesPage />);
        const branch = await screen.findByRole("button", {
          name: "feature/custom-command",
        });
        const card = branch.closest<HTMLElement>('[data-slot="card"]')!;
        const more = within(card).getByRole("button", { name: "More" });
        const openCommand = async () => {
          fireEvent.keyDown(more, { key: "Enter" });
          fireEvent.click(
            await screen.findByRole("menuitem", { name: "Run command" }),
          );
          return screen.findByRole("dialog", { name: "Run custom" });
        };

        const firstDialog = within(await openCommand());
        expect(firstDialog.queryByText("Run in")).toBeNull();
        fireEvent.click(firstDialog.getByRole("button", { name: "Cancel" }));
        await waitFor(() => expect(document.activeElement).toBe(more));

        const dialog = within(await openCommand());
        const script = dialog.getByRole<HTMLTextAreaElement>("textbox", {
          name: "Shell script",
        });
        expect(document.activeElement).toBe(script);
        const run = dialog.getByRole<HTMLButtonElement>("button", {
          name: "Run",
        });
        expect(run.disabled).toBe(true);
        fireEvent.change(script, { target: { value: "pwd" } });
        fireEvent.click(run);
        expect((await dialog.findByRole("alert")).textContent).toContain(
          "Could not start command",
        );
        expect(script.value).toBe("pwd");
        expect(navigation.push).not.toHaveBeenCalled();

        fireEvent.click(run);
        await waitFor(() =>
          expect(navigation.push).toHaveBeenCalledWith(
            "/dashboard/commands/runs/custom-run",
          ),
        );
        const input = {
          script: "pwd",
          origin: "MANUAL",
          worktreeId: "worktree-2",
          idempotencyKey: expect.any(String),
        };
        expect(launch).toHaveBeenCalledTimes(2);
        expect(launch).toHaveBeenNthCalledWith(1, { input });
        expect(launch.mock.calls[1]).toEqual(launch.mock.calls[0]);
      });

      test("disables worktree operations while the codebase has a blocking job", async () => {
        const response = (await request("query Fixture")) as unknown as {
          worktreeOverview: WorktreeOverview;
        };
        response.worktreeOverview.agents[0]!.codebases[0]!.blockingJob = {
          id: "job-1",
          kind: "codebase.refresh",
          status: "RUNNING",
        } as never;
        request.mockResolvedValue(response);

        render(<WorktreesPage />);
        await screen.findByText("feature/AIDE-24");
        fireEvent.pointerDown(
          screen.getByRole("button", { name: "Customize worktree" }),
          { button: 0, ctrlKey: false },
        );

        for (const name of [
          "Rename branch",
          "Change branch",
          "Change branch to main",
          "Commit",
        ]) {
          expect(
            (await screen.findByRole("menuitem", { name })).hasAttribute(
              "data-disabled",
            ),
          ).toBe(true);
        }
      });

      test("a build blocks only its own worktree actions", async () => {
        const response = (await request("query Fixture")) as unknown as {
          worktreeOverview: WorktreeOverview;
        };
        const group = response.worktreeOverview.agents[0]!.codebases[0]!;
        const first = group.worktrees[0]!;
        group.blockingJob = null;
        first.baseBehind = 2;
        const sibling = structuredClone(first);
        sibling.id = "worktree-sibling";
        sibling.branch = "feature/sibling";
        sibling.folder = "/workspaces/sibling";
        sibling.relativePath = "sibling";
        sibling.blockingJob = null;
        first.blockingJob = {
          id: "build-job",
          kind: "ios.build.run",
          status: "RUNNING",
        } as never;
        group.worktrees.push(sibling);
        request.mockResolvedValue(response);
        render(<WorktreesPage />);
        await screen.findByText("feature/sibling");
        const sync = screen.getAllByRole("button", {
          name: "Sync",
        }) as HTMLButtonElement[];
        expect(sync).toHaveLength(2);
        expect(sync[0]!.disabled).toBe(true);
        expect(sync[1]!.disabled).toBe(false);
        const merge = screen.getAllByRole("button", {
          name: /^(Merge|Auto Merge)$/,
        }) as HTMLButtonElement[];
        expect(merge).toHaveLength(2);
        expect(merge[0]!.disabled).toBe(true);
        expect(merge[1]!.disabled).toBe(false);
      });

      test("starts a session or plan on the card's own worktree", async () => {
        render(<WorktreesPage />);
        await screen.findByText("feature/AIDE-24");

        expect(
          screen
            .getByRole("link", { name: "New session" })
            .getAttribute("href"),
        ).toBe("/ai/drafts/new?kind=session&worktree=worktree-1");
        expect(
          screen.getByRole("link", { name: "New plan" }).getAttribute("href"),
        ).toBe("/ai/drafts/new?kind=plan&worktree=worktree-1");
      });

      test.each([
        { layout: "cards", allowed: true },
        { layout: "table", allowed: true },
        { layout: "cards", allowed: false },
        { layout: "table", allowed: false },
      ])(
        "shows reviewer assignment in $layout only when allowed: $allowed",
        async ({ layout, allowed }) => {
          const response = (await request("query Fixture")) as unknown as {
            worktreeOverview: WorktreeOverview;
          };
          response.worktreeOverview.agents[0]!.codebases[0]!.worktrees[0]!.canAssignReviewers =
            allowed;
          response.worktreeOverview.agents[0]!.agent.connectionStatus =
            "OFFLINE";
          request.mockClear();
          request.mockResolvedValue(response);
          window.localStorage.setItem("worktrees-layout", layout);

          render(<WorktreesPage />);
          await screen.findByText("feature/AIDE-24");
          const assign = screen.queryByRole("button", {
            name: "Assign reviewers",
          });
          if (allowed) {
            expect(assign).not.toBeNull();
            expect(assign!.hasAttribute("disabled")).toBe(false);
          } else expect(assign).toBeNull();
          expect(
            request.mock.calls.find(([query]) =>
              query.includes("query WorktreeOverview"),
            )?.[0],
          ).toContain("canAssignReviewers");
        },
      );

      test("does not link to a new run from an unavailable worktree", async () => {
        const response = (await request("query Fixture")) as unknown as {
          worktreeOverview: WorktreeOverview;
        };
        response.worktreeOverview.agents[0]!.codebases[0]!.worktrees[0]!.availability =
          "MISSING";
        request.mockClear();

        render(<WorktreesPage />);
        await screen.findByText("feature/AIDE-24");

        expect(screen.queryByRole("link", { name: "New session" })).toBeNull();
        expect(screen.queryByRole("link", { name: "New plan" })).toBeNull();
        expect(
          (
            screen.getByRole("button", {
              name: "New session",
            }) as HTMLButtonElement
          ).disabled,
        ).toBe(true);
        expect(
          (
            screen.getByRole("button", {
              name: "New plan",
            }) as HTMLButtonElement
          ).disabled,
        ).toBe(true);
      });

      test("publishes a renamed tracked branch under its new name", async () => {
        const response = await request<{ worktreeOverview: WorktreeOverview }>(
          "query Fixture",
        );
        const worktree =
          response.worktreeOverview.agents[0]!.codebases[0]!.worktrees[0]!;
        worktree.branch = "feature/AIDE-24-renamed";
        render(<WorktreesPage />);

        const publish = await screen.findByRole("button", { name: "Publish" });
        request.mockResolvedValueOnce({
          runWorktreeOperation: { id: "publish-job" },
        } as never);
        fireEvent.click(publish);

        await waitFor(() =>
          expect(request).toHaveBeenCalledWith(
            expect.stringContaining("mutation RunWorktreeOperation"),
            {
              input: {
                worktreeId: "worktree-1",
                operation: "PUBLISH",
                expectedBranch: "feature/AIDE-24-renamed",
                requestId: expect.any(String),
              },
            },
          ),
        );
      });

      test("pulls the branch onto its upstream", async () => {
        const response = (await request("query Fixture")) as unknown as {
          worktreeOverview: WorktreeOverview;
        };
        const worktree =
          response.worktreeOverview.agents[0]!.codebases[0]!.worktrees[0]!;
        worktree.upstream = "origin/feature/AIDE-24";
        worktree.behind = 2;
        request.mockClear();

        render(<WorktreesPage />);
        await screen.findByText("feature/AIDE-24");
        request.mockResolvedValueOnce({
          runWorktreeOperation: { id: "job-1" },
        } as never);
        fireEvent.click(screen.getByRole("button", { name: "Pull" }));

        await waitFor(() =>
          expect(request).toHaveBeenCalledWith(
            expect.stringContaining("mutation RunWorktreeOperation"),
            {
              input: {
                worktreeId: "worktree-1",
                operation: "PULL",
                requestId: expect.any(String),
              },
            },
          ),
        );
      });

      test.each(["cards", "table"])(
        "keeps action errors local and independently dismissible in %s",
        async (layout) => {
          const response = (await request("query Fixture")) as unknown as {
            worktreeOverview: WorktreeOverview;
          };
          const group = response.worktreeOverview.agents[0]!.codebases[0]!;
          group.worktrees.push({
            ...group.worktrees[0]!,
            id: "worktree-2",
            branch: "feature/AIDE-25",
            upstream: "origin/feature/AIDE-25",
            folder: "/workspaces/repo-aide-25",
            relativePath: "repo-aide-25",
            primary: false,
            ticketKey: null,
            ticketTitle: null,
            ticketStatus: null,
            pullRequest: null,
            latestBuild: null,
          });
          const failures = new Map([["worktree-1", "First push failed"]]);
          request.mockImplementation(async (query, variables) => {
            if (query.includes("query CommandTargetSummaries")) {
              const { targets } = variables as {
                targets: { resourceKind: string; resourceId: string }[];
              };
              return {
                commandTargetSummaries: targets.map((target) => ({
                  ...target,
                  commands: [],
                  activeRuns: [],
                  recentRuns: [],
                })),
              } as never;
            }
            if (query.includes("mutation RunWorktreeOperation")) {
              const { input } = variables as {
                input: { worktreeId: string };
              };
              const failure = failures.get(input.worktreeId);
              if (failure) throw new Error(failure);
              return { runWorktreeOperation: { id: "push-job" } } as never;
            }
            return response as never;
          });
          window.localStorage.setItem("worktrees-layout", layout);
          render(<WorktreesPage />);
          const firstBranch = await screen.findByRole("button", {
            name: "feature/AIDE-24",
          });
          const secondBranch = screen.getByRole("button", {
            name: "feature/AIDE-25",
          });
          const actionsFor = (branch: HTMLElement) =>
            (layout === "cards"
              ? branch.closest('[data-slot="card"]')
              : branch.closest("tr")?.nextElementSibling) as HTMLElement;
          const firstActions = within(actionsFor(firstBranch));
          const secondActions = within(actionsFor(secondBranch));

          fireEvent.click(firstActions.getByRole("button", { name: "Push" }));
          await firstActions.findByText("First push failed");
          expect(firstBranch.getAttribute("aria-expanded")).toBe("false");
          expect(secondActions.queryByRole("alert")).toBeNull();
          expect(screen.getAllByRole("alert")).toHaveLength(1);

          // A successful action on another worktree must preserve this error.
          await act(async () =>
            fireEvent.click(
              secondActions.getByRole("button", { name: "Push" }),
            ),
          );
          expect(firstActions.getByText("First push failed")).toBeDefined();

          failures.set("worktree-2", "Second push failed");
          fireEvent.click(secondActions.getByRole("button", { name: "Push" }));
          await secondActions.findByText("Second push failed");
          expect(screen.getAllByRole("alert")).toHaveLength(2);
          fireEvent.click(
            firstActions.getByRole("button", { name: "Dismiss error" }),
          );
          expect(screen.queryByText("First push failed")).toBeNull();
          expect(secondActions.getByText("Second push failed")).toBeDefined();
          expect(navigation.push).not.toHaveBeenCalled();

          failures.delete("worktree-2");
          await act(async () =>
            fireEvent.click(
              secondActions.getByRole("button", { name: "Push" }),
            ),
          );
          expect(screen.queryByRole("alert")).toBeNull();
        },
      );

      test("clears a worktree index lock after confirmation", async () => {
        render(<WorktreesPage />);
        await screen.findByText("feature/AIDE-24");

        fireEvent.pointerDown(screen.getByRole("button", { name: "More" }), {
          button: 0,
          ctrlKey: false,
        });
        fireEvent.click(
          await screen.findByRole("menuitem", { name: "Clear lock" }),
        );
        request.mockResolvedValueOnce({
          runWorktreeOperation: { id: "job-clear-lock" },
        } as never);
        fireEvent.click(
          await screen.findByRole("menuitem", { name: "Confirm" }),
        );

        await waitFor(() =>
          expect(request).toHaveBeenCalledWith(
            expect.stringContaining("mutation RunWorktreeOperation"),
            {
              input: {
                worktreeId: "worktree-1",
                operation: "CLEAR_LOCK",
                requestId: expect.any(String),
              },
            },
          ),
        );
      });

      test("marks a worktree dirty when every change is staged", async () => {
        const response = (await request("query Fixture")) as unknown as {
          worktreeOverview: WorktreeOverview;
        };
        const worktree =
          response.worktreeOverview.agents[0]!.codebases[0]!.worktrees[0]!;
        worktree.hasStagedChanges = true;
        worktree.hasUnstagedChanges = false;
        request.mockClear();

        render(<WorktreesPage />);
        await screen.findByText("feature/AIDE-24");

        expect(screen.getByText("Dirty")).toBeDefined();
      });

      test("renames the checked-out branch from the worktree menu", async () => {
        render(<WorktreesPage />);
        await screen.findByText("feature/AIDE-24");

        fireEvent.pointerDown(
          screen.getByRole("button", { name: "Tags: feature/AIDE-24" }),
          { button: 0, ctrlKey: false },
        );
        fireEvent.click(
          await screen.findByRole("menuitem", { name: "Rename branch" }),
        );
        const dialog = await screen.findByRole("dialog", {
          name: "Rename branch",
        });
        const field = within(dialog).getByRole("textbox", {
          name: "Branch name",
        });
        expect((field as HTMLInputElement).value).toBe("feature/AIDE-24");
        const confirm = within(dialog).getByRole("button", {
          name: "Rename branch",
        });
        expect((confirm as HTMLButtonElement).disabled).toBe(true);

        request
          .mockResolvedValueOnce({
            renameWorktreeBranch: { id: "rename-job" },
          } as never)
          .mockResolvedValueOnce({
            agentJob: { status: "SUCCEEDED" },
          } as never);
        fireEvent.change(field, {
          target: { value: "feature/AIDE-24-updated" },
        });
        fireEvent.click(confirm);
        await waitFor(() =>
          expect(request).toHaveBeenCalledWith(
            expect.stringContaining("mutation RenameWorktreeBranch"),
            {
              input: {
                worktreeId: "worktree-1",
                expectedBranch: "feature/AIDE-24",
                branchName: "feature/AIDE-24-updated",
                requestId: expect.any(String),
              },
            },
          ),
        );
        await waitFor(() =>
          expect(
            screen.queryByRole("dialog", { name: "Rename branch" }),
          ).toBeNull(),
        );
      });

      test("restores focus to the worktree menu when cancelling a rename", async () => {
        render(<WorktreesPage />);
        const trigger = await screen.findByRole("button", {
          name: "Tags: feature/AIDE-24",
        });
        trigger.focus();
        fireEvent.keyDown(trigger, { key: "Enter" });

        const rename = await screen.findByRole("menuitem", {
          name: "Rename branch",
        });
        rename.focus();
        fireEvent.keyDown(rename, { key: "Enter" });

        const dialog = await screen.findByRole("dialog", {
          name: "Rename branch",
        });
        const field = within(dialog).getByRole("textbox", {
          name: "Branch name",
        });
        expect(document.activeElement).toBe(field);

        fireEvent.keyDown(field, { key: "Escape" });
        await waitFor(() => expect(document.activeElement).toBe(trigger));
      });

      test("keeps the change branch popover open with an agent-relative path", async () => {
        render(<WorktreesPage />);
        await screen.findByText("feature/AIDE-24");

        fireEvent.pointerDown(
          screen.getByRole("button", { name: "Tags: feature/AIDE-24" }),
          { button: 0, ctrlKey: false },
        );
        fireEvent.click(
          await screen.findByRole("menuitem", { name: "Change branch" }),
        );

        await waitFor(() => {
          expect(
            document.querySelector('[data-slot="dropdown-menu-content"]'),
          ).toBeNull();
          const popover = document.querySelector(
            '[data-slot="popover-content"]',
          );
          expect(popover).toBeTruthy();
          expect(popover?.querySelector("p")?.textContent).toBe("repo");
        });
        expect(
          screen.getByRole("heading", { name: "Change branch" }),
        ).toBeDefined();
        navigation.push.mockClear();
        fireEvent.click(screen.getByRole("heading", { name: "Change branch" }));
        expect(navigation.push).not.toHaveBeenCalled();
      });

      test.each(["cards", "table"])(
        "excludes occupied default branches from the %s branch chooser",
        async (layout) => {
          window.localStorage.setItem("worktrees-layout", layout);
          const response = (await request("query Fixture")) as unknown as {
            worktreeOverview: WorktreeOverview;
          };
          const group = response.worktreeOverview.agents[0]!.codebases[0]!;
          const feature = group.worktrees[0]!;
          group.codebase.localBranches = [
            "main",
            feature.branch!,
            "release/available",
          ];
          group.codebase.remoteBranches = [...group.codebase.localBranches];
          group.worktrees.push({
            ...feature,
            id: "worktree-main",
            primary: false,
            branch: "main",
            isDefaultBranch: true,
            folder: "/workspaces/main",
            gitDirectory: "/workspaces/repo/.git/worktrees/main",
            ticketKey: null,
            ticketTitle: null,
            pullRequest: null,
          });

          render(<WorktreesPage />);
          fireEvent.pointerDown(
            await screen.findByRole("button", {
              name: "Tags: feature/AIDE-24",
            }),
            { button: 0, ctrlKey: false },
          );
          expect(
            screen.queryByRole("menuitem", { name: "Change branch to main" }),
          ).toBeNull();
          fireEvent.click(
            await screen.findByRole("menuitem", { name: "Change branch" }),
          );
          const chooser = within(
            (
              await screen.findByRole("heading", { name: "Change branch" })
            ).closest('[data-slot="popover-content"]') as HTMLElement,
          );
          fireEvent.click(
            chooser.getByRole("tab", { name: "Existing branch" }),
          );
          fireEvent.click(
            chooser.getByRole("combobox", { name: "Existing branch" }),
          );

          expect(
            await screen.findByRole("option", { name: /^release\/available,/ }),
          ).toBeDefined();
          expect(screen.queryByRole("option", { name: /^main,/ })).toBeNull();
        },
      );

      test("offers matching agents and warns about dirty existing destinations", async () => {
        const response = (await request("query Fixture")) as unknown as {
          worktreeOverview: WorktreeOverview;
        };
        const source = response.worktreeOverview.agents[0]!;
        source.agent.capabilities.push("worktree.move.push", "worktree.delete");
        const target = structuredClone(source);
        target.agent.id = "agent-2";
        target.agent.name = "Laptop";
        target.agent.hostname = "laptop.local";
        target.agent.capabilities = [
          "worktree.move.checkout",
          "worktree.delete",
        ];
        target.codebases[0]!.codebase.id = "codebase-2";
        target.codebases[0]!.codebase.folder = "/workspaces/destination";
        target.codebases[0]!.worktrees[0]!.id = "worktree-2";
        target.codebases[0]!.worktrees[0]!.codebaseId = "codebase-2";
        target.codebases[0]!.worktrees[0]!.folder = "/workspaces/destination";
        target.codebases[0]!.worktrees[0]!.gitDirectory =
          "/workspaces/destination/.git";
        target.codebases[0]!.worktrees[0]!.branch = "main";
        target.codebases[0]!.worktrees[0]!.hasUnstagedChanges = true;
        response.worktreeOverview.agents.push(target);
        request.mockClear();

        render(<WorktreesPage />);
        await screen.findByText("feature/AIDE-24");
        fireEvent.pointerDown(
          screen.getAllByRole("button", { name: "Customize worktree" })[0]!,
          { button: 0, ctrlKey: false },
        );
        fireEvent.click(
          await screen.findByRole("menuitem", { name: "Move to agent" }),
        );
        expect(
          await screen.findByRole("heading", { name: "Move to agent" }),
        ).toBeDefined();
        expect(screen.getByText("Laptop · Codex")).toBeDefined();
        fireEvent.click(
          screen.getByRole("combobox", { name: "Destination worktree" }),
        );
        fireEvent.click(
          await screen.findByRole("option", { name: /main · \./ }),
        );
        expect(
          await screen.findByText(/destination has uncommitted changes/i),
        ).toBeDefined();
        expect(
          (
            screen.getByRole("checkbox", {
              name: "Delete old worktree after moving",
            }) as HTMLButtonElement
          ).disabled,
        ).toBe(true);
      });

      test("confirms forced linked-worktree and optional remote deletion", async () => {
        const response = (await request("query Fixture")) as unknown as {
          worktreeOverview: WorktreeOverview;
        };
        const agent = response.worktreeOverview.agents[0]!;
        agent.agent.capabilities.push("worktree.delete");
        const group = agent.codebases[0]!;
        group.codebase.remoteBranches.push("feature/AIDE-24");
        group.worktrees[0]!.primary = false;
        request.mockClear();

        render(<WorktreesPage />);
        await screen.findByText("feature/AIDE-24");
        fireEvent.pointerDown(
          screen.getByRole("button", { name: "Customize worktree" }),
          { button: 0, ctrlKey: false },
        );
        const deleteItem = await screen.findByRole("menuitem", {
          name: "Delete worktree",
        });
        expect(deleteItem.getAttribute("data-variant")).toBe("destructive");
        fireEvent.click(deleteItem);
        expect(
          await screen.findByRole("heading", { name: "Delete worktree" }),
        ).toBeDefined();
        expect(screen.getByText(/permanently lost/i)).toBeDefined();
        expect(
          screen.getByRole("checkbox", {
            name: "Also delete origin/feature/AIDE-24",
          }),
        ).toBeDefined();
      });

      test("uses shadcn items and color toggles in the tag manager dialog", async () => {
        render(<WorktreesPage />);
        await screen.findByText("feature/AIDE-24");

        fireEvent.pointerDown(
          screen.getByRole("button", { name: "Tags: feature/AIDE-24" }),
          { button: 0, ctrlKey: false },
        );
        fireEvent.click(
          await screen.findByRole("menuitem", { name: "Manage tags" }),
        );

        const dialog = await screen.findByRole("dialog", {
          name: "Manage tags",
        });
        expect(
          within(dialog).getByText("Ready").closest('[data-slot="item"]'),
        ).not.toBeNull();
        fireEvent.click(within(dialog).getByRole("button", { name: "Edit" }));
        expect(within(dialog).getByRole("textbox")).toHaveProperty(
          "value",
          "Ready",
        );

        const fuchsia = within(dialog).getByRole("radio", { name: "fuchsia" });
        expect(fuchsia.getAttribute("data-slot")).toBe("toggle-group-item");
        fireEvent.click(fuchsia);
        expect(fuchsia.getAttribute("aria-checked")).toBe("true");
      });

      test("uses shadcn items and an empty state in the hidden worktrees dialog", async () => {
        render(<WorktreesPage />);
        await screen.findByText("feature/AIDE-24");
        const overviewResponse = await request.mock.results[0]?.value;
        // The card's quick actions load their runs on a timer, so a queued `once`
        // response can land on that request instead of the dialog's. Answering by
        // operation keeps the dialog's data off the call order.
        let hidden = [
          {
            id: "hidden-1",
            branch: "feature/hidden",
            folder: "/workspaces/hidden",
          },
        ];
        request.mockImplementation(async (query) => {
          if (query.includes("query HiddenWorktrees"))
            return { hiddenWorktrees: hidden } as never;
          if (query.includes("mutation PurgeHidden")) {
            hidden = [];
            return { purgeHiddenWorktree: true } as never;
          }
          return overviewResponse as never;
        });

        fireEvent.click(screen.getByRole("button", { name: "Hidden (0)" }));
        const dialog = await screen.findByRole("dialog", {
          name: "Hidden worktrees",
        });
        expect(
          (await within(dialog).findByText("feature/hidden")).closest(
            '[data-slot="item"]',
          ),
        ).not.toBeNull();

        fireEvent.click(within(dialog).getByRole("button", { name: "Purge" }));

        const emptyMessage = await within(dialog).findByText(
          "No hidden worktrees.",
        );
        expect(emptyMessage.closest('[data-slot="empty"]')).not.toBeNull();
      });
    }

    if (section === "details") {
      test("opens pull request actions from the PR badge", async () => {
        window.localStorage.setItem("worktrees-layout", "table");
        render(<WorktreesPage />);
        await screen.findByText("feature/AIDE-24");

        expect(
          screen
            .getByRole("link", { name: "Comments: 0" })
            .getAttribute("href"),
        ).toBe("/github/comments?pullRequest=openai%2Fcodex%2317");

        fireEvent.pointerDown(screen.getByRole("button", { name: "PR #17" }), {
          button: 0,
          ctrlKey: false,
        });

        const github = await screen.findByRole("menuitem", {
          name: "Open in GitHub",
        });
        const details = screen.getByRole("menuitem", { name: "Open details" });
        expect(github.getAttribute("href")).toBe(
          "https://github.com/openai/codex/pull/17",
        );
        expect(github.getAttribute("target")).toBe("_blank");
        expect(details.getAttribute("href")).toContain(
          "/github/pull-requests/openai/codex/17",
        );
      });

      test("opens the Jira ticket drawer from the ticket key and title", async () => {
        render(<WorktreesPage />);
        await screen.findByText("feature/AIDE-24");

        fireEvent.click(
          screen.getByRole("button", {
            name: "AIDE-24 — Add worktrees page",
          }),
        );

        expect(await screen.findByRole("dialog")).toBeDefined();
        expect(new URLSearchParams(window.location.search).get("issue")).toBe(
          "AIDE-24",
        );
        await waitFor(() =>
          expect(request).toHaveBeenCalledWith(
            expect.stringContaining("query JiraTicket"),
            { issueKey: "AIDE-24" },
            { signal: expect.any(AbortSignal) },
          ),
        );
      });

      test("opens the Jira ticket drawer from the ticket status badge", async () => {
        render(<WorktreesPage />);
        await screen.findByText("feature/AIDE-24");

        fireEvent.click(screen.getByRole("button", { name: "In Progress" }));

        expect(await screen.findByRole("dialog")).toBeDefined();
        expect(new URLSearchParams(window.location.search).get("issue")).toBe(
          "AIDE-24",
        );
        await waitFor(() =>
          expect(request).toHaveBeenCalledWith(
            expect.stringContaining("query JiraTicket"),
            { issueKey: "AIDE-24" },
            { signal: expect.any(AbortSignal) },
          ),
        );
      });

      test("searches and updates the base branch from the worktree card", async () => {
        const fixture = (await request("query Fixture")) as unknown as {
          worktreeOverview: WorktreeOverview;
        };
        const group = fixture.worktreeOverview.agents[0]!.codebases[0]!;
        const worktree = group.worktrees[0]!;
        group.codebase.remoteBranches.push("develop", "release/2.0");
        request.mockImplementation(async (query, variables) => {
          if (query.includes("mutation UpdateWorktreeBase")) {
            const baseBranchOverride = variables?.baseBranch as string | null;
            return {
              updateWorktreeBaseBranch: {
                ...worktree,
                baseBranch: baseBranchOverride ?? group.codebase.defaultBranch,
                baseBranchOverride,
              },
            } as never;
          }
          return fixture as never;
        });
        render(<WorktreesPage />);
        await screen.findByText("feature/AIDE-24");

        const editBase = screen.getByRole("button", {
          name: "Edit base branch",
        });
        const baseControl = editBase.parentElement!;
        expect(within(baseControl).queryByRole("combobox")).toBeNull();
        fireEvent.click(editBase);

        const search = await screen.findByRole("combobox", {
          name: "Search branches",
        });
        expect(document.activeElement).toBe(search);
        expect(screen.getByRole("option", { name: "develop" })).toBeDefined();

        fireEvent.change(search, { target: { value: "release" } });
        expect(screen.queryByRole("option", { name: "develop" })).toBeNull();
        fireEvent.click(screen.getByRole("option", { name: "release/2.0" }));

        expect(request).toHaveBeenCalledWith(
          expect.stringContaining("mutation UpdateWorktreeBase"),
          { id: "worktree-1", baseBranch: "release/2.0" },
        );
        await within(baseControl).findByText("release/2.0");
        fireEvent.click(
          within(baseControl).getByRole("button", { name: "Edit base branch" }),
        );

        fireEvent.click(
          await screen.findByRole("option", { name: /Inherit remote default/ }),
        );
        expect(request).toHaveBeenCalledWith(
          expect.stringContaining("mutation UpdateWorktreeBase"),
          { id: "worktree-1", baseBranch: null },
        );
        await within(baseControl).findByText("main");
      });

      test("lists commits oldest first on the expanded worktree card", async () => {
        const response = (await request("query Fixture")) as unknown as {
          worktreeOverview: WorktreeOverview;
        };
        response.worktreeOverview.agents[0]!.codebases[0]!.worktrees[0]!.baseAhead = 2;
        render(<WorktreesPage />);
        const commitsBadge = await screen.findByRole("button", {
          name: "Commits: 2",
        });
        request.mockResolvedValueOnce({
          inspectWorktree: {
            commits: [
              { sha: "11111111", subject: "Update search", additions: 2 },
              { sha: "22222222", subject: "Add search", additions: 1 },
            ].map((commit) => ({
              ...commit,
              authorName: "Codex",
              authoredAt: new Date(0).toISOString(),
              deletions: 0,
            })),
            changes: [],
            commitsTruncated: false,
            changesTruncated: false,
          },
        } as never);
        fireEvent.click(commitsBadge);

        const table = await screen.findByRole("table", { name: "Commits (2)" });
        expect(
          within(table)
            .getAllByRole("row")
            .map((row) => within(row).getAllByRole("cell")[0]?.textContent),
        ).toEqual(["22222222", "11111111"]);
      });

      test("toggles commits and expandable file changes from the commits badge", async () => {
        window.localStorage.setItem("worktrees-layout", "table");
        render(<WorktreesPage />);
        await screen.findByText("feature/AIDE-24");
        request.mockResolvedValueOnce({
          inspectWorktree: {
            commits: [
              {
                sha: "1234567890abcdef",
                subject: "Keep worktree details compact",
                authorName: "Codex",
                authoredAt: new Date(0).toISOString(),
                additions: 12,
                deletions: 3,
              },
            ],
            changes: [
              {
                path: "src/components/worktrees/worktrees-page.tsx",
                staged: true,
                unstaged: true,
                untracked: false,
                conflicted: false,
                stagedAdditions: 4,
                stagedDeletions: 1,
                unstagedAdditions: 2,
                unstagedDeletions: 0,
              },
            ],
            commitsTruncated: false,
            changesTruncated: false,
          },
        } as never);

        const commitsBadge = screen.getByRole("button", { name: "Commits: 1" });
        expect(commitsBadge.getAttribute("aria-expanded")).toBe("false");
        fireEvent.click(commitsBadge);

        expect(
          await screen.findByRole("table", { name: "Commits (1)" }),
        ).toBeDefined();
        expect(
          screen.getByRole("group", { name: "Changes (1)" }),
        ).toBeDefined();
        const detail = screen.getByTestId("worktree-detail");
        expect(detail.className).toContain("space-y-4");
        expect(detail.className).not.toContain("grid-cols-2");
        const commitMessage = screen.getByText("Keep worktree details compact");
        expect(commitMessage.className).toContain("whitespace-normal");
        expect(commitMessage.className).toContain("break-words");
        expect(commitMessage.className).not.toContain("truncate");
        expect(
          screen.getByTitle("src/components/worktrees/worktrees-page.tsx"),
        ).toBeDefined();
        expect(
          screen
            .getByTitle("src/components/worktrees/worktrees-page.tsx")
            .closest("button")?.className,
        ).toContain("py-1.5");
        expect(
          screen.getByText("Staged").closest('[data-slot="badge"]'),
        ).toBeNull();
        expect(
          screen.getByText("Unstaged").closest('[data-slot="badge"]'),
        ).toBeNull();
        const changeButton = screen.getByRole("button", {
          name: /src\/components\/worktrees\/worktrees-page\.tsx/,
        });
        expect(changeButton.getAttribute("aria-expanded")).toBe("false");
        const writeText = vi.fn().mockResolvedValue(undefined);
        const originalClipboard = Object.getOwnPropertyDescriptor(
          navigator,
          "clipboard",
        );
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: { writeText },
        });
        try {
          const commitRow = commitMessage.closest("tr")!;
          for (const [row, label, value] of [
            [
              changeButton,
              "Copy file path",
              "/workspaces/repo/src/components/worktrees/worktrees-page.tsx",
            ],
            [
              changeButton,
              "Copy relative file path",
              "src/components/worktrees/worktrees-page.tsx",
            ],
            [commitRow, "Copy shortened commit hash", "12345678"],
            [commitRow, "Copy full commit hash", "1234567890abcdef"],
            [commitRow, "Copy commit message", "Keep worktree details compact"],
          ] as const) {
            fireEvent.contextMenu(row);
            fireEvent.click(
              await screen.findByRole("menuitem", { name: label }),
            );
            await waitFor(() =>
              expect(writeText).toHaveBeenLastCalledWith(value),
            );
            await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
          }
          expect(changeButton.getAttribute("aria-expanded")).toBe("false");
          expect(navigation.push).not.toHaveBeenCalled();
        } finally {
          if (originalClipboard)
            Object.defineProperty(navigator, "clipboard", originalClipboard);
          else Reflect.deleteProperty(navigator, "clipboard");
        }
        request.mockImplementation(async (query) => {
          if (query.includes("mutation InspectWorktreeDiff")) {
            return {
              inspectWorktreeDiff: {
                files: [],
                patch: "@@ -1 +1 @@\n-before\n+after",
                image: false,
                binary: false,
                truncated: false,
                beforeAvailable: true,
                afterAvailable: true,
              },
            } as never;
          }
          return {} as never;
        });
        request.mockClear();
        fireEvent.click(changeButton);
        expect(changeButton.getAttribute("aria-expanded")).toBe("true");
        await waitFor(() => {
          for (const scope of ["STAGED", "UNSTAGED"]) {
            expect(request).toHaveBeenCalledWith(
              expect.stringContaining("mutation InspectWorktreeDiff"),
              {
                input: expect.objectContaining({
                  worktreeId: "worktree-1",
                  scope,
                  path: "src/components/worktrees/worktrees-page.tsx",
                }),
              },
            );
          }
        });
        expect(commitsBadge.getAttribute("aria-expanded")).toBe("true");
        fireEvent.click(commitsBadge);
        expect(screen.queryByRole("table", { name: "Commits (1)" })).toBeNull();
      });

      test.each(["Refresh", "Fetch now"])(
        "refreshes the inspection for an expanded worktree after %s",
        async (button) => {
          render(<WorktreesPage />);
          await screen.findByText("feature/AIDE-24");
          const overviewResponse = await request.mock.results[0]?.value;
          request.mockResolvedValueOnce({
            inspectWorktree: {
              commits: [],
              changes: [
                {
                  path: "old-file.ts",
                  staged: false,
                  unstaged: true,
                  untracked: false,
                  conflicted: false,
                  stagedAdditions: null,
                  stagedDeletions: null,
                  unstagedAdditions: 1,
                  unstagedDeletions: 0,
                },
              ],
              commitsTruncated: false,
              changesTruncated: false,
            },
          } as never);
          fireEvent.click(
            screen.getByRole("button", { name: "feature/AIDE-24" }),
          );
          expect(await screen.findByText("old-file.ts")).toBeDefined();

          const refreshedInspection = {
            inspectWorktree: {
              commits: [],
              changes: [
                {
                  path: "new-file.ts",
                  staged: true,
                  unstaged: false,
                  untracked: false,
                  conflicted: false,
                  stagedAdditions: 2,
                  stagedDeletions: 1,
                  unstagedAdditions: null,
                  unstagedDeletions: null,
                },
              ],
              commitsTruncated: false,
              changesTruncated: false,
            },
          };
          // Quick actions also load on a timer. Match requests by operation so that
          // background work cannot consume the refresh or inspection response.
          request.mockImplementation(async (query) => {
            if (query.includes("fetchCodebases"))
              return {
                fetchCodebases: {
                  jobs: [
                    {
                      id: "fetch-job-1",
                      agentId: "agent-1",
                      payload: { codebaseId: "codebase-1" },
                      status: "SUCCEEDED",
                      error: null,
                      updatedAt: new Date().toISOString(),
                      result: {
                        worktreesRefreshedAt: new Date().toISOString(),
                      },
                    },
                  ],
                  skipped: [],
                },
              } as never;
            if (query.includes("mutation RefreshWorktrees"))
              return { refreshWorktrees: 1 } as never;
            if (query.includes("mutation InspectWorktree"))
              return refreshedInspection as never;
            return overviewResponse as never;
          });
          fireEvent.click(screen.getByRole("button", { name: button }));

          expect(
            await screen.findByText("new-file.ts", undefined, {
              timeout: 10_000,
            }),
          ).toBeDefined();
          expect(screen.queryByText("old-file.ts")).toBeNull();
          if (button === "Refresh")
            expect(request).toHaveBeenCalledWith(
              expect.stringContaining("mutation RefreshWorktrees"),
            );
        },
      );

      test("refreshes expanded details when live worktree activity arrives", async () => {
        window.localStorage.setItem("worktrees-layout", "table");
        const activityCallbacks: Array<() => void> = [];
        subscriptions.mockReturnValue({
          subscribe: vi.fn(
            (
              operation: { query: string },
              sink: { next: (value: unknown) => void },
            ) => {
              if (operation.query.includes("WorktreeInspectionChanged")) {
                activityCallbacks.push(() =>
                  sink.next({
                    data: {
                      worktreeInspectionChanged: {
                        worktreeId: "worktree-1",
                        branch: "feature/AIDE-24",
                        headSha: "def456",
                        upstream: "origin/feature/AIDE-24",
                        ahead: 1,
                        behind: 0,
                        syncState: "AHEAD",
                        baseAhead: 2,
                        baseBehind: 0,
                        hasStagedChanges: false,
                        hasUnstagedChanges: true,
                        observedAt: new Date().toISOString(),
                      },
                    },
                  }),
                );
              }
              return vi.fn();
            },
          ),
        } as never);
        render(<WorktreesPage />);
        await screen.findByText("feature/AIDE-24");
        request.mockResolvedValueOnce({
          inspectWorktree: {
            commits: [],
            changes: [
              {
                path: "before-save.ts",
                staged: false,
                unstaged: true,
                untracked: false,
                conflicted: false,
                stagedAdditions: null,
                stagedDeletions: null,
                unstagedAdditions: 1,
                unstagedDeletions: 0,
              },
            ],
            commitsTruncated: false,
            changesTruncated: false,
          },
        } as never);
        fireEvent.click(
          screen.getByRole("button", { name: "feature/AIDE-24" }),
        );
        expect(await screen.findByText("before-save.ts")).toBeDefined();
        await waitFor(() => expect(activityCallbacks).toHaveLength(1));

        request.mockResolvedValueOnce({
          inspectWorktree: {
            commits: [],
            changes: [
              {
                path: "after-save.ts",
                staged: false,
                unstaged: true,
                untracked: false,
                conflicted: false,
                stagedAdditions: null,
                stagedDeletions: null,
                unstagedAdditions: 2,
                unstagedDeletions: 0,
              },
            ],
            commitsTruncated: false,
            changesTruncated: false,
          },
        } as never);
        activityCallbacks[0]!();

        expect(await screen.findByText("after-save.ts")).toBeDefined();
        expect(screen.getByText("Dirty")).toBeDefined();
        expect(
          screen.getByRole("button", { name: "Commits: 2" }),
        ).toBeDefined();
        expect(screen.getByText("1 ahead")).toBeDefined();
        expect(screen.queryByText("before-save.ts")).toBeNull();
      });

      test("retries the live subscription after a transient error", async () => {
        let liveAttempts = 0;
        const liveSubscription = { fail: null as (() => void) | null };
        subscriptions.mockReturnValue({
          subscribe: vi.fn(
            (
              operation: { query: string },
              sink: { error: (value: unknown) => void },
            ) => {
              if (operation.query.includes("WorktreeInspectionChanged")) {
                liveAttempts += 1;
                if (liveAttempts === 1) {
                  liveSubscription.fail = () =>
                    sink.error(new Error("temporary"));
                }
              }
              return vi.fn();
            },
          ),
        } as never);
        render(<WorktreesPage />);
        await screen.findByText("feature/AIDE-24");
        request.mockResolvedValueOnce({
          inspectWorktree: {
            commits: [],
            changes: [],
            commitsTruncated: false,
            changesTruncated: false,
          },
        } as never);
        fireEvent.click(
          screen.getByRole("button", { name: "feature/AIDE-24" }),
        );
        expect(await screen.findByText("The worktree is clean.")).toBeDefined();

        vi.useFakeTimers();
        try {
          liveSubscription.fail?.();
          await vi.advanceTimersByTimeAsync(1_000);
        } finally {
          vi.useRealTimers();
        }
        expect(liveAttempts).toBe(2);
      });
    }

    if (section === "filters") {
      test("switches to the compact table and remembers the choice", async () => {
        render(<WorktreesPage />);
        await screen.findByText("feature/AIDE-24");
        const tableLayout = screen.getByRole("radio", { name: "Table layout" });
        expect(tableLayout.getAttribute("data-slot")).toBe("toggle-group-item");
        fireEvent.click(tableLayout);
        await waitFor(() =>
          expect(window.localStorage.getItem("worktrees-layout")).toBe("table"),
        );
        expect(tableLayout.getAttribute("aria-checked")).toBe("true");
        expect(
          screen.getByRole("columnheader", { name: "Branch" }),
        ).toBeDefined();
      });

      test("only badges the non-zero side of the origin comparison", async () => {
        const response = (await request("query Fixture")) as unknown as {
          worktreeOverview: WorktreeOverview;
        };
        const worktree =
          response.worktreeOverview.agents[0]!.codebases[0]!.worktrees[0]!;
        worktree.ahead = 0;
        worktree.behind = 24;
        worktree.syncState = "BEHIND";
        request.mockClear();

        render(<WorktreesPage />);
        await screen.findByText("feature/AIDE-24");
        expect(screen.getByText("24 behind")).toBeDefined();
        expect(screen.queryByText("0 ahead")).toBeNull();
      });

      test("falls back to a dash only when the pull request row is empty", async () => {
        window.localStorage.setItem("worktrees-layout", "table");
        const response = (await request("query Fixture")) as unknown as {
          worktreeOverview: WorktreeOverview;
        };
        const worktree =
          response.worktreeOverview.agents[0]!.codebases[0]!.worktrees[0]!;
        worktree.pullRequest = null;
        request.mockClear();

        render(<WorktreesPage />);
        await screen.findByText("feature/AIDE-24");
        expect(
          screen.getByRole("button", { name: "Commits: 1" }),
        ).toBeDefined();
        expect(screen.queryByText("—")).toBeNull();

        worktree.baseAhead = 0;
        cleanup();
        render(<WorktreesPage />);
        await screen.findByText("feature/AIDE-24");
        expect(screen.getByText("—")).toBeDefined();
        expect(screen.queryByRole("button", { name: "Commits: 0" })).toBeNull();
      });

      test.each(["GITHUB", "GITLAB"] as const)(
        "opens %s review details from a worktree table without navigating",
        async (provider) => {
          window.localStorage.setItem("worktrees-layout", "table");
          const response = (await request("query Fixture")) as unknown as {
            worktreeOverview: WorktreeOverview;
          };
          const worktree =
            response.worktreeOverview.agents[0]!.codebases[0]!.worktrees[0]!;
          const pr = worktree.pullRequest!;
          if (provider === "GITLAB") {
            worktree.pullRequest = null;
            worktree.sourceControlRequest = {
              provider,
              id: "MR_24",
              number: 24,
              title: "Change",
              url: "https://gitlab.example/acme/repo/-/merge_requests/24",
              isDraft: false,
              headRefName: worktree.branch!,
              headRefOid: "abc",
              createdAt: new Date(0).toISOString(),
              projectId: "project-1",
              state: "OPENED",
              approvalState: "APPROVED",
            };
          }
          request.mockClear();
          request.mockImplementation(async (query) =>
            query.includes("query WorktreeReviewStatus")
              ? ({
                  worktreeReviewStatus: {
                    worktreeId: worktree.id,
                    requestId: provider === "GITHUB" ? pr.id : "MR_24",
                    provider,
                    requestUrl:
                      provider === "GITHUB"
                        ? pr.url
                        : worktree.sourceControlRequest!.url,
                    requestOpen: true,
                    reviewers: [
                      {
                        id: "alice",
                        username: "alice",
                        name: "Alice Approver",
                        avatarUrl: null,
                        url: null,
                      },
                    ],
                    approvedReviewerIds: ["alice"],
                    currentReviewerIds: [],
                    requirements: [],
                    issues: [],
                    discoveryComplete: true,
                  },
                } as never)
              : (response as never),
          );
          render(<WorktreesPage />);
          const label = provider === "GITHUB" ? `PR #${pr.number}` : "MR !24";
          const badge = await screen.findByRole("button", {
            name: `Review details for ${label}`,
          });
          expect(
            request.mock.calls.some(([query]) =>
              query.includes("query WorktreeReviewStatus"),
            ),
          ).toBe(false);
          fireEvent.click(badge);
          expect(await screen.findByText("Alice Approver")).toBeDefined();
          expect(navigation.push).not.toHaveBeenCalled();
          expect(
            screen
              .getByRole("link", { name: `Open ${label}` })
              .getAttribute("href"),
          ).toContain(provider === "GITHUB" ? "github" : "gitlab");
        },
      );

      test("shows GitLab merge requests and pipelines for the worktree", async () => {
        window.localStorage.setItem("worktrees-layout", "table");
        const response = (await request("query Fixture")) as unknown as {
          worktreeOverview: WorktreeOverview;
        };
        const worktree =
          response.worktreeOverview.agents[0]!.codebases[0]!.worktrees[0]!;
        worktree.pullRequest = null;
        worktree.sourceControlRequest = {
          provider: "GITLAB",
          id: "merge-request-24",
          number: 24,
          title: "Add GitLab pipelines",
          url: "https://gitlab.com/acme/widgets/-/merge_requests/24",
          isDraft: false,
          headRefName: "feature/AIDE-24",
          headRefOid: "abc",
          createdAt: new Date(0).toISOString(),
          projectId: "project-1",
          state: "OPENED",
          worktreeId: "worktree-1",
          detailedMergeStatus: "mergeable",
          approvalState: "APPROVED",
          unresolvedDiscussionsCount: 2,
        };
        worktree.gitLabPipelines = [
          {
            id: "pipeline-42",
            projectId: "project-1",
            iid: "42",
            ref: "feature/AIDE-24",
            branch: "feature/AIDE-24",
            sha: "abc",
            source: "push",
            status: "SUCCESS",
            canRetry: true,
            webUrl: "https://gitlab.com/acme/widgets/-/pipelines/42",
            mergeRequests: [],
            worktreeId: "worktree-1",
            worktreeHighlightColor: "blue",
            startedAt: null,
            createdAt: null,
            updatedAt: null,
            finishedAt: null,
            duration: null,
            queuedDuration: null,
          },
        ];
        request.mockClear();
        request.mockImplementation(async (query) => {
          if (query.includes("mutation GitLabWorktreePipelineRetry(")) {
            worktree.gitLabPipelines![0] = {
              ...worktree.gitLabPipelines![0]!,
              status: "PENDING",
              canRetry: false,
            };
            return {
              runGitLabPipelineAction: { execution: null },
            } as never;
          }
          return response as never;
        });

        render(<WorktreesPage />);
        await screen.findByText("feature/AIDE-24");
        expect(screen.getByText("Approved")).toBeDefined();
        expect(
          screen
            .getByRole("link", { name: "Comments: 2" })
            .getAttribute("href"),
        ).toBe("/gitlab/comments?project=project-1&iid=24");
        fireEvent.pointerDown(screen.getByRole("button", { name: "MR !24" }), {
          button: 0,
          ctrlKey: false,
        });
        expect(
          screen
            .getByRole("menuitem", { name: "Open in GitLab" })
            .getAttribute("href"),
        ).toBe("https://gitlab.com/acme/widgets/-/merge_requests/24");
        expect(
          screen
            .getByRole("menuitem", { name: "Open details" })
            .getAttribute("href"),
        ).toBe("/gitlab/merge-requests/project-1/24");
        fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
        fireEvent.pointerDown(
          screen.getByRole("button", { name: "Pipelines: Success" }),
          { button: 0, ctrlKey: false },
        );
        expect(
          (await screen.findByText("#42 · feature/AIDE-24"))
            .closest("a")
            ?.getAttribute("href"),
        ).toBe("https://gitlab.com/acme/widgets/-/pipelines/42");
        expect(
          within(screen.getByRole("menu")).getByText("Success").className,
        ).toContain("text-emerald");
        expect(screen.queryByText("SUCCESS")).toBeNull();
        fireEvent.click(
          within(screen.getByRole("menu")).getByRole("menuitem", {
            name: "Retry",
          }),
        );
        await screen.findByLabelText("Pipelines: Pending");
        expect(request).toHaveBeenCalledWith(
          expect.stringContaining("runGitLabPipelineAction"),
          { projectId: "project-1", pipelineId: "pipeline-42" },
        );
        expect(request).toHaveBeenCalledWith(
          expect.stringContaining("savedOnly: true"),
          { appId: null },
          expect.objectContaining({ signal: expect.any(AbortSignal) }),
        );
        expect(
          within(screen.getByRole("menu"))
            .getByRole("menuitem", { name: "Retry" })
            .getAttribute("aria-disabled"),
        ).toBe("true");
        expect(navigation.push).not.toHaveBeenCalled();
      });

      test("names the agent on the card instead of its hostname", async () => {
        render(<WorktreesPage />);
        await screen.findByText("feature/AIDE-24");
        expect(screen.getByText("Agent")).toBeDefined();
        expect(screen.getAllByText("Studio Mac")).toHaveLength(2);
        expect(screen.queryByText("studio.local")).toBeNull();
      });

      test("groups by repository and remembers the choice", async () => {
        render(<WorktreesPage />);
        await screen.findByText("feature/AIDE-24");
        expect(
          screen.getByRole("heading", { level: 2, name: "Studio Mac" }),
        ).toBeDefined();

        fireEvent.click(
          screen.getByRole("combobox", { name: "Group worktrees" }),
        );
        fireEvent.click(
          await screen.findByRole("option", { name: "Group by repository" }),
        );

        await waitFor(() =>
          expect(window.localStorage.getItem("worktrees-group-by")).toBe(
            "repository",
          ),
        );
        expect(
          screen.getByRole("heading", { level: 2, name: "Codex" }),
        ).toBeDefined();
        expect(
          screen.getByRole("heading", { level: 3, name: "Studio Mac" }),
        ).toBeDefined();
      });

      test("remembers the search and filter selections", async () => {
        render(<WorktreesPage />);
        await screen.findByText("feature/AIDE-24");
        fireEvent.change(
          screen.getByRole("searchbox", { name: "Search worktrees" }),
          {
            target: { value: "nothing-matches" },
          },
        );
        await waitFor(() =>
          expect(
            JSON.parse(
              window.localStorage.getItem("worktrees-filters") ?? "{}",
            ),
          ).toMatchObject({ query: "nothing-matches" }),
        );

        cleanup();
        render(<WorktreesPage />);
        expect(await screen.findByText("No matching worktrees")).toBeDefined();
        expect(
          (
            screen.getByRole("searchbox", {
              name: "Search worktrees",
            }) as HTMLInputElement
          ).value,
        ).toBe("nothing-matches");
      });

      test("remembers app scoped filters separately from the full list", async () => {
        render(<WorktreesPage appId="app-1" />);
        await screen.findByText("feature/AIDE-24");
        fireEvent.change(
          screen.getByRole("searchbox", { name: "Search worktrees" }),
          { target: { value: "nothing-matches" } },
        );
        await waitFor(() =>
          expect(
            JSON.parse(
              window.localStorage.getItem("worktrees-filters:app-1") ?? "{}",
            ),
          ).toMatchObject({ query: "nothing-matches" }),
        );
        expect(window.localStorage.getItem("worktrees-filters")).toBeNull();

        cleanup();
        render(<WorktreesPage appId="app-1" />);
        expect(await screen.findByText("No matching worktrees")).toBeDefined();

        cleanup();
        render(<WorktreesPage />);
        expect(await screen.findByText("feature/AIDE-24")).toBeDefined();
      });

      test("filters worktrees by uncommitted changes", async () => {
        render(<WorktreesPage />);
        await screen.findByText("feature/AIDE-24");
        const changesFilter = screen.getByRole("combobox", {
          name: "Filter by changes",
        });

        fireEvent.pointerDown(changesFilter, {
          button: 0,
          ctrlKey: false,
          pointerType: "mouse",
        });
        fireEvent.click(
          await screen.findByRole("option", { name: "Dirty worktrees" }),
        );
        expect(await screen.findByText("No matching worktrees")).toBeDefined();

        fireEvent.pointerDown(changesFilter, {
          button: 0,
          ctrlKey: false,
          pointerType: "mouse",
        });
        fireEvent.click(
          await screen.findByRole("option", { name: "Clean worktrees" }),
        );
        expect(await screen.findByText("feature/AIDE-24")).toBeDefined();
      });

      test.each([
        [
          "changes=dirty&branches=all",
          "Dirty worktrees",
          "All branches",
          false,
        ],
        [
          "changes=all&branches=non-default",
          "All worktrees",
          "Not on default branch",
          true,
        ],
      ] as const)(
        "opens counter link filters over remembered selections: %s",
        async (params, changes, branches, visible) => {
          window.localStorage.setItem(
            "worktrees-filters",
            JSON.stringify({
              changes: "clean",
              branches: "open-pull-requests",
            }),
          );
          window.history.replaceState(
            null,
            "",
            `/dashboard/worktrees?${params}`,
          );
          render(<WorktreesPage />);
          expect(
            (await screen.findByRole("combobox", { name: "Filter by changes" }))
              .textContent,
          ).toContain(changes);
          expect(
            screen.getByRole("combobox", { name: "Filter by branch" })
              .textContent,
          ).toContain(branches);
          if (visible)
            expect(await screen.findByText("feature/AIDE-24")).toBeDefined();
          else
            expect(
              await screen.findByText("No matching worktrees"),
            ).toBeDefined();
        },
      );

      test("switches counter filters while Worktrees is already open", async () => {
        const page = render(<WorktreesPage />);
        await screen.findByText("feature/AIDE-24");
        window.history.pushState(
          null,
          "",
          "/dashboard/worktrees?changes=dirty&branches=all",
        );
        page.rerender(<WorktreesPage />);
        expect(await screen.findByText("No matching worktrees")).toBeDefined();
        window.history.pushState(
          null,
          "",
          "/dashboard/worktrees?changes=all&branches=non-default",
        );
        page.rerender(<WorktreesPage />);
        expect(await screen.findByText("feature/AIDE-24")).toBeDefined();
        expect(
          screen.getByRole("combobox", { name: "Filter by changes" })
            .textContent,
        ).toContain("All worktrees");
        expect(
          screen.getByRole("combobox", { name: "Filter by branch" })
            .textContent,
        ).toContain("Not on default branch");
      });

      test("allows changing a linked filter and applying the counter link again", async () => {
        window.history.replaceState(
          null,
          "",
          "/dashboard/worktrees?changes=dirty&branches=all&view=worktrees",
        );
        const page = render(<WorktreesPage />);
        await screen.findByText("No matching worktrees");
        fireEvent.pointerDown(
          screen.getByRole("combobox", { name: "Filter by changes" }),
          { button: 0, ctrlKey: false, pointerType: "mouse" },
        );
        fireEvent.click(
          await screen.findByRole("option", { name: "Clean worktrees" }),
        );
        expect(await screen.findByText("feature/AIDE-24")).toBeDefined();
        expect(new URLSearchParams(window.location.search).get("changes")).toBe(
          "clean",
        );
        expect(new URLSearchParams(window.location.search).get("view")).toBe(
          "worktrees",
        );
        window.history.pushState(
          null,
          "",
          "/dashboard/worktrees?changes=dirty&branches=all",
        );
        page.rerender(<WorktreesPage />);
        expect(await screen.findByText("No matching worktrees")).toBeDefined();
      });

      test("remembers the open pull requests filter independently for app views", async () => {
        render(<WorktreesPage appId="app-1" />);
        await screen.findByText("feature/AIDE-24");
        fireEvent.pointerDown(
          screen.getByRole("combobox", { name: "Filter by branch" }),
          {
            button: 0,
            ctrlKey: false,
            pointerType: "mouse",
          },
        );
        fireEvent.click(
          await screen.findByRole("option", { name: "Open pull requests" }),
        );
        await waitFor(() =>
          expect(
            JSON.parse(
              window.localStorage.getItem("worktrees-filters:app-1") ?? "{}",
            ),
          ).toMatchObject({ branches: "open-pull-requests" }),
        );
        expect(window.localStorage.getItem("worktrees-filters")).toBeNull();
        cleanup();
        render(<WorktreesPage appId="app-1" />);
        expect(
          (await screen.findByRole("combobox", { name: "Filter by branch" }))
            .textContent,
        ).toContain("Open pull requests");
      });

      test("filters and remembers worktrees not on the default branch", async () => {
        render(<WorktreesPage />);
        await screen.findByText("feature/AIDE-24");
        const branchFilter = screen.getByRole("combobox", {
          name: "Filter by branch",
        });

        fireEvent.pointerDown(branchFilter, {
          button: 0,
          ctrlKey: false,
          pointerType: "mouse",
        });
        fireEvent.click(
          await screen.findByRole("option", { name: "Not on default branch" }),
        );

        expect(await screen.findByText("feature/AIDE-24")).toBeDefined();
        await waitFor(() =>
          expect(
            JSON.parse(
              window.localStorage.getItem("worktrees-filters") ?? "{}",
            ),
          ).toMatchObject({ branches: "non-default" }),
        );
      });

      test("switches a worktree to the default branch from its menu", async () => {
        render(<WorktreesPage />);
        await screen.findByText("feature/AIDE-24");
        fireEvent.pointerDown(
          screen.getByRole("button", { name: "Customize worktree" }),
          { button: 0, ctrlKey: false },
        );
        request.mockResolvedValueOnce({
          changeWorktreeBranch: { id: "job-1" },
        } as never);
        request.mockResolvedValueOnce({
          job: { id: "job-1", status: "SUCCEEDED", error: null },
        } as never);
        fireEvent.click(
          await screen.findByRole("menuitem", {
            name: "Change branch to main",
          }),
        );
        await waitFor(() =>
          expect(request).toHaveBeenCalledWith(
            expect.stringContaining("mutation ChangeWorktreeBranch"),
            {
              input: {
                worktreeId: "worktree-1",
                selection: {
                  mode: "EXISTING",
                  branchName: "main",
                  baseBranch: "main",
                },
                requestId: expect.any(String),
                stashOnFailure: false,
              },
            },
          ),
        );
      });

      test("ignores a remembered filter whose agent is gone", async () => {
        window.localStorage.setItem(
          "worktrees-filters",
          JSON.stringify({
            query: "",
            agentId: "agent-removed",
            repositoryId: "__all__",
          }),
        );
        render(<WorktreesPage />);
        expect(await screen.findByText("feature/AIDE-24")).toBeDefined();
      });
    }
  });
}
