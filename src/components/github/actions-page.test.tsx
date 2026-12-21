import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { controlPlaneRequest } from "@/lib/control-plane-client";

import { ActionsPage } from "./actions-page";

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

vi.mock("@/lib/control-plane-client", () => ({
  onControlPlaneRecovery: vi.fn(() => vi.fn()),
  controlPlaneRequest: vi.fn(),
  controlPlaneSubscriptions: () => ({ subscribe: vi.fn(() => vi.fn()) }),
}));

const requestMock = vi.mocked(controlPlaneRequest);

class ResizeObserverMock {
  observe() {}
  unobserve() {}
  disconnect() {}
}

function loadNextBatch() {
  fireEvent.click(screen.getByRole("button", { name: "Load more" }));
}

Object.defineProperties(HTMLElement.prototype, {
  hasPointerCapture: { configurable: true, value: () => false },
  releasePointerCapture: { configurable: true, value: () => undefined },
  scrollIntoView: { configurable: true, value: () => undefined },
  setPointerCapture: { configurable: true, value: () => undefined },
});

const run = {
  id: "44",
  workflowId: "workflow-1",
  repositoryGithubId: "repository-1",
  codebaseRepositoryId: "codebase-repository-1",
  repositoryNameWithOwner: "acme/widgets",
  repositoryUrl: "https://github.com/acme/widgets",
  name: "CI",
  displayTitle: "APP-42 Ship widgets",
  runNumber: 44,
  runAttempt: 1,
  event: "pull_request",
  status: "FAILURE",
  url: "https://github.com/acme/widgets/actions/runs/44",
  headBranch: "feature/APP-42",
  headSha: "abcdef123456",
  checkSuiteId: "check-suite-44",
  canRetry: true,
  retryUnavailableReason: null,
  pullRequests: [
    {
      number: 17,
      url: "https://github.com/upstream/widgets/pull/17",
      otherAuthorUsername: "mona",
    },
    {
      number: 18,
      url: "https://github.com/acme/widgets/pull/18",
      otherAuthorUsername: null,
    },
  ],
  jiraKey: "APP-42",
  worktreeId: "worktree-1",
  worktreeHighlightColor: null as string | null,
  startedAt: "2026-07-17T12:00:00.000Z",
  createdAt: "2026-07-17T12:00:00.000Z",
  updatedAt: "2026-07-17T12:05:00.000Z",
};

const jobs = [
  {
    id: "441",
    name: "test",
    status: "FAILURE",
    url: "https://github.com/acme/widgets/actions/runs/44/job/441",
    canRetry: true,
    retryUnavailableReason: null,
    steps: [
      { number: 1, name: "Set up job", status: "SUCCESS" },
      { number: 2, name: "Run tests", status: "FAILURE" },
    ],
  },
];

beforeEach(() => {
  global.ResizeObserver = ResizeObserverMock;
  window.history.replaceState(null, "", "/github/actions");
  requestMock.mockImplementation(async (query, variables) => {
    if (query.includes("GitHubPageConfiguration")) {
      return {
        githubSettings: {
          tokenConfigured: true,
          defaultJiraKeyRegex: String.raw`\b([A-Z]+-\d+)\b`,
          updatedAt: new Date(0).toISOString(),
        },
      } as never;
    }
    if (query.includes("query GitHubActionsWorkflowRuns")) {
      const filtered = variables?.codebaseRepositoryId;
      const after = variables?.after;
      return {
        githubActionsWorkflowRuns: {
          items: after
            ? [
                {
                  ...run,
                  id: "43",
                  runNumber: 43,
                  displayTitle: "Older run",
                  startedAt: "2026-07-16T12:00:00.000Z",
                  createdAt: "2026-07-16T12:00:00.000Z",
                  updatedAt: "2026-07-16T12:05:00.000Z",
                },
              ]
            : [run],
          repositories: [
            {
              id: "codebase-repository-1",
              nameWithOwner: "acme/widgets",
              url: "https://github.com/acme/widgets",
            },
          ],
          repositoryErrors: filtered
            ? []
            : [
                {
                  codebaseRepositoryId: "codebase-repository-2",
                  nameWithOwner: "acme/private",
                  message: "Resource not accessible by token",
                },
              ],
          hasNextPage: !after,
          endCursor: after ? null : "cursor-1",
        },
      } as never;
    }
    if (query.includes("query GitHubActionsWorkflowJobs")) {
      return { githubActionsWorkflowJobs: jobs } as never;
    }
    if (query.includes("RetryGitHubWorkflowJob")) {
      return { retryGitHubWorkflowJob: true } as never;
    }
    if (query.includes("RetryGitHubPipeline")) {
      return {
        retryGitHubPipeline: {
          id: "check-suite-44",
          name: "CI",
          status: "QUEUED",
          url: run.url,
          checkSuiteId: "check-suite-44",
          canRetry: false,
          retryUnavailableReason: "NOT_COMPLETED",
          jobs: [],
        },
      } as never;
    }
    if (query.includes("CancelGitHubActionsWorkflowRun")) {
      return { cancelGitHubActionsWorkflowRun: true } as never;
    }
    if (query.includes("GitHubPullRequestMergeOptions")) {
      return {
        githubPullRequestMergeOptions: {
          availableMethods: ["SQUASH"],
          commitEmails: [],
          defaultCommitEmail: null,
          defaultCommitHeadline: "APP-42 Ship widgets (#17)",
          defaultCommitBody: "",
          canMerge: true,
          blockedReason: null,
        },
      } as never;
    }
    if (query.includes("query JiraTicket")) {
      throw new Error("Jira is not configured in this test");
    }
    throw new Error(`Unexpected operation: ${query}`);
  });
});

afterEach(() => {
  cleanup();
  requestMock.mockReset();
});

describe("ActionsPage", () => {
  test("tints the row of a run whose worktree has a highlight", async () => {
    requestMock.mockImplementation(async (query) => {
      if (query.includes("GitHubPageConfiguration")) {
        return {
          githubSettings: {
            tokenConfigured: true,
            defaultJiraKeyRegex: String.raw`\b([A-Z]+-\d+)\b`,
            updatedAt: new Date(0).toISOString(),
          },
        } as never;
      }
      if (query.includes("query GitHubActionsWorkflowRuns")) {
        return {
          githubActionsWorkflowRuns: {
            items: [{ ...run, worktreeHighlightColor: "violet" }],
            repositories: [
              {
                id: "codebase-repository-1",
                nameWithOwner: "acme/widgets",
                url: "https://github.com/acme/widgets",
              },
            ],
            repositoryErrors: [],
            hasNextPage: false,
            endCursor: null,
          },
        } as never;
      }
      throw new Error(`Unexpected operation: ${query}`);
    });

    render(<ActionsPage />);

    const row = await screen.findByRole("row", {
      name: /APP-42 Ship widgets/,
    });
    expect(row.className).toContain("bg-violet-500/10");
    const cells = within(row).getAllByRole("cell");
    expect(cells[0]?.className).toContain(
      "shadow-[inset_4px_0_0_var(--color-violet-500)]",
    );
  });

  test("leaves the run row untinted when its worktree has no highlight", async () => {
    render(<ActionsPage />);

    const row = await screen.findByRole("row", {
      name: /APP-42 Ship widgets/,
    });
    expect(row.className).not.toContain("bg-violet-500/10");
    const cells = within(row).getAllByRole("cell");
    expect(cells[0]?.className).not.toContain("shadow-[inset");
  });

  test("keeps paginated runs in creation order when an older run starts later", async () => {
    requestMock.mockImplementation(async (query, variables) => {
      if (query.includes("GitHubPageConfiguration")) {
        return {
          githubSettings: {
            tokenConfigured: true,
            defaultJiraKeyRegex: String.raw`\b([A-Z]+-\d+)\b`,
            updatedAt: new Date(0).toISOString(),
          },
        } as never;
      }
      if (query.includes("query GitHubActionsWorkflowRuns")) {
        const after = variables?.after;
        return {
          githubActionsWorkflowRuns: {
            items: after
              ? [
                  {
                    ...run,
                    id: "42",
                    runNumber: 42,
                    displayTitle: "Older rerun",
                    startedAt: "2026-07-18T14:00:00.000Z",
                    createdAt: "2026-07-15T12:00:00.000Z",
                  },
                ]
              : [
                  {
                    ...run,
                    id: "44",
                    displayTitle: "Newest run",
                    startedAt: "2026-07-18T12:00:00.000Z",
                    createdAt: "2026-07-18T12:00:00.000Z",
                  },
                  {
                    ...run,
                    id: "43",
                    runNumber: 43,
                    displayTitle: "Middle run",
                    startedAt: "2026-07-17T12:00:00.000Z",
                    createdAt: "2026-07-17T12:00:00.000Z",
                  },
                ],
            repositories: [
              {
                id: "codebase-repository-1",
                nameWithOwner: "acme/widgets",
                url: "https://github.com/acme/widgets",
              },
            ],
            repositoryErrors: [],
            hasNextPage: !after,
            endCursor: after ? null : "cursor-1",
          },
        } as never;
      }
      throw new Error(`Unexpected operation: ${query}`);
    });

    render(<ActionsPage />);
    const newestRow = (await screen.findByRole("row", {
      name: /Newest run/,
    })) as HTMLTableRowElement;
    const middleRow = screen.getByRole("row", {
      name: /Middle run/,
    }) as HTMLTableRowElement;

    act(() => loadNextBatch());

    const olderRow = (await screen.findByRole("row", {
      name: /Older rerun/,
    })) as HTMLTableRowElement;
    expect(newestRow.rowIndex).toBeLessThan(middleRow.rowIndex);
    expect(middleRow.rowIndex).toBeLessThan(olderRow.rowIndex);
    expect(screen.getByText("Wednesday, July 15, 2026")).toBeDefined();
  });

  test("shows credential and codebase empty states", async () => {
    requestMock.mockResolvedValueOnce({
      githubSettings: {
        tokenConfigured: false,
        defaultJiraKeyRegex: "",
        updatedAt: new Date(0).toISOString(),
      },
    } as never);
    const credentialView = render(<ActionsPage />);
    expect(
      await screen.findByText("Connect GitHub to view Actions"),
    ).toBeDefined();
    credentialView.unmount();

    requestMock.mockImplementation(async (query) => {
      if (query.includes("GitHubPageConfiguration")) {
        return {
          githubSettings: {
            tokenConfigured: true,
            defaultJiraKeyRegex: "",
            updatedAt: new Date(0).toISOString(),
          },
        } as never;
      }
      return {
        githubActionsWorkflowRuns: {
          items: [],
          repositories: [],
          repositoryErrors: [],
          hasNextPage: false,
          endCursor: null,
        },
      } as never;
    });
    render(<ActionsPage />);
    expect(await screen.findByText("No GitHub codebases")).toBeDefined();
  });

  test("does not automatically paginate and explicit refresh bypasses the list cache", async () => {
    render(<ActionsPage />);
    await screen.findByRole("row", { name: /APP-42 Ship widgets/ });
    expect(
      requestMock.mock.calls.filter(([query]) =>
        query.includes("query GitHubActionsWorkflowRuns"),
      ),
    ).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Load more" })).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() =>
      expect(requestMock).toHaveBeenCalledWith(
        expect.stringContaining("query GitHubActionsWorkflowRuns"),
        expect.objectContaining({ forceRefresh: true }),
      ),
    );
  });

  test("keeps an empty bounded batch resumable instead of displaying the terminal empty state", async () => {
    const base = requestMock.getMockImplementation()!;
    requestMock.mockImplementation(async (query, variables, options) =>
      query.includes("query GitHubActionsWorkflowRuns")
        ? ({
            githubActionsWorkflowRuns: {
              items: [],
              repositories: [
                {
                  id: "codebase-repository-1",
                  nameWithOwner: "acme/widgets",
                  url: "https://github.com/acme/widgets",
                },
              ],
              repositoryErrors: [],
              hasNextPage: true,
              endCursor: "continuation",
            },
          } as never)
        : base(query, variables, options),
    );
    render(<ActionsPage />);
    expect(
      await screen.findByRole("button", { name: "Load more" }),
    ).toBeDefined();
    expect(
      screen.getByText(
        "More history remains. Load another batch to find older matching runs.",
      ),
    ).toBeDefined();
    expect(
      requestMock.mock.calls.filter(([query]) =>
        query.includes("query GitHubActionsWorkflowRuns"),
      ),
    ).toHaveLength(1);
  });

  test("keeps an earlier repository failure visible instead of declaring an incomplete history empty", async () => {
    const base = requestMock.getMockImplementation()!;
    const failure = {
      codebaseRepositoryId: "repo",
      nameWithOwner: "acme/widgets",
      message: "Could not verify run ownership",
    };
    requestMock.mockImplementation(async (query, variables, options) =>
      query.includes("query GitHubActionsWorkflowRuns")
        ? ({
            githubActionsWorkflowRuns: {
              items: [],
              repositories: [{ id: "repo", nameWithOwner: "acme/widgets" }],
              repositoryErrors: variables?.after ? [] : [failure],
              hasNextPage: !variables?.after,
              endCursor: variables?.after ? null : "continuation",
            },
          } as never)
        : base(query, variables, options),
    );
    render(<ActionsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Load more" }));
    await waitFor(() =>
      expect(screen.queryByText(/Load(ing)? more/i)).toBeNull(),
    );
    expect(screen.getByText(failure.message)).toBeDefined();
    expect(screen.queryByText("No workflow runs")).toBeNull();
  });

  test("enables latest-only by default and reloads when it is disabled", async () => {
    render(<ActionsPage />);

    const latestOnly = await screen.findByRole("checkbox", {
      name: "Latest only",
    });
    expect(latestOnly.getAttribute("aria-checked")).toBe("true");
    await waitFor(() =>
      expect(requestMock).toHaveBeenCalledWith(
        expect.stringContaining("latestOnly: $latestOnly"),
        expect.objectContaining({ latestOnly: true }),
      ),
    );
    expect(window.location.search).toBe("");

    fireEvent.click(latestOnly);

    await waitFor(() =>
      expect(requestMock).toHaveBeenCalledWith(
        expect.stringContaining("query GitHubActionsWorkflowRuns"),
        expect.objectContaining({ latestOnly: false }),
      ),
    );
    expect(window.location.search).toBe("?scope=MINE&latest=false");
  });

  test("loads the saved checkout scope, allows page overrides and restores explicit browser navigation", async () => {
    requestMock.mockResolvedValueOnce({
      githubSettings: { tokenConfigured: true },
      actionCenterSettings: {
        includeCheckedOutBranches: true,
        showAllPipelines: false,
      },
    } as never);
    window.history.replaceState(null, "", "/github/actions?latest=false");
    render(<ActionsPage />);
    const scope = await screen.findByRole("combobox", { name: "Run scope" });
    expect(scope.textContent).toContain(
      "My pull requests and checked-out branches",
    );
    expect(requestMock).toHaveBeenCalledWith(
      expect.stringContaining("scope: $scope"),
      expect.objectContaining({
        scope: "RELEVANT",
        latestOnly: false,
        after: null,
      }),
    );
    fireEvent.keyDown(scope, { key: "Enter" });
    fireEvent.click(
      await screen.findByRole("option", { name: "All workflow runs" }),
    );
    await waitFor(() =>
      expect(requestMock).toHaveBeenCalledWith(
        expect.stringContaining("scope: $scope"),
        expect.objectContaining({
          scope: "ALL",
          latestOnly: false,
          after: null,
        }),
      ),
    );
    expect(window.location.search).toContain("scope=ALL");
    window.history.pushState(
      null,
      "",
      "/github/actions?scope=MINE&repository=codebase-repository-1&branch=feature",
    );
    fireEvent(window, new PopStateEvent("popstate"));
    await waitFor(() =>
      expect(requestMock).toHaveBeenCalledWith(
        expect.stringContaining("scope: $scope"),
        expect.objectContaining({
          scope: "MINE",
          latestOnly: true,
          branch: "feature",
          after: null,
        }),
      ),
    );
    expect(
      requestMock.mock.calls.some(([query]) =>
        query.includes("saveActionCenterSettings"),
      ),
    ).toBe(false);
  });

  test("loads an explicitly disabled latest-only filter from the URL", async () => {
    window.history.replaceState(null, "", "/github/actions?latest=false");

    render(<ActionsPage />);

    const latestOnly = await screen.findByRole("checkbox", {
      name: "Latest only",
    });
    expect(latestOnly.getAttribute("aria-checked")).toBe("false");
    await waitFor(() =>
      expect(requestMock).toHaveBeenCalledWith(
        expect.stringContaining("query GitHubActionsWorkflowRuns"),
        expect.objectContaining({ latestOnly: false }),
      ),
    );
  });

  test("renders related links, filters and explicitly loads more runs", async () => {
    render(<ActionsPage />);

    expect(
      await screen.findByRole("heading", { name: "GitHub Actions" }),
    ).toBeDefined();
    const row = await screen.findByRole("row", {
      name: /APP-42 Ship widgets/,
    });
    expect(within(row).getByRole("button", { name: "#18" })).toBeDefined();
    fireEvent.pointerDown(
      within(row).getByRole("button", { name: "#17 · @mona" }),
      { button: 0, ctrlKey: false },
    );
    expect(
      screen
        .getByRole("menuitem", { name: "Open in GitHub" })
        .getAttribute("href"),
    ).toBe("https://github.com/upstream/widgets/pull/17");
    expect(
      screen
        .getByRole("menuitem", { name: "Open details" })
        .getAttribute("href"),
    ).toBe("/github/pull-requests/upstream/widgets/17");
    fireEvent.click(screen.getByRole("menuitem", { name: "Merge" }));
    const mergeDialog = await screen.findByRole("dialog", {
      name: "Merge pull request",
    });
    expect(
      await within(mergeDialog).findByDisplayValue("APP-42 Ship widgets (#17)"),
    ).toBeDefined();
    fireEvent.click(
      within(mergeDialog).getByRole("button", { name: "Cancel" }),
    );
    const workflowLink = within(row)
      .getAllByRole("link")
      .find((link) => link.getAttribute("href") === run.url);
    expect(workflowLink?.getAttribute("href")).toBe(run.url);
    expect(workflowLink?.className).toContain("hover:bg-muted");
    expect(workflowLink?.className).not.toContain("hover:underline");
    expect(within(row).getByText("Duration 5m")).toBeDefined();
    expect(
      within(row).getByRole("button", { name: "APP-42" }).className,
    ).toContain("hover:bg-primary/80");
    const expandRun = within(row).getByRole("button", {
      name: "Show jobs for APP-42 Ship widgets",
    });
    fireEvent.pointerDown(
      within(row).getByRole("button", {
        name: "Actions: APP-42 Ship widgets",
      }),
      { button: 0, ctrlKey: false, pointerType: "mouse" },
    );
    expect(expandRun.getAttribute("aria-expanded")).toBe("false");
    expect(
      screen.getByRole("menuitem", { name: "View" }).getAttribute("href"),
    ).toBe(run.url);
    expect(
      screen.getByRole("menuitem", { name: "Worktree" }).getAttribute("href"),
    ).toBe("/dashboard/worktrees/worktree-1");
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(screen.getByText("acme/private:")).toBeDefined();

    expect(screen.getByRole("button", { name: "Load more" })).toBeDefined();
    act(() => {
      loadNextBatch();
      loadNextBatch();
    });
    expect(await screen.findByText("Older run")).toBeDefined();
    expect(screen.getByText("Friday, July 17, 2026")).toBeDefined();
    expect(screen.getByText("Thursday, July 16, 2026")).toBeDefined();
    expect(requestMock).toHaveBeenCalledWith(
      expect.stringContaining("query GitHubActionsWorkflowRuns"),
      expect.objectContaining({ after: "cursor-1" }),
    );
    expect(
      requestMock.mock.calls.filter(
        ([query, variables]) =>
          String(query).includes("query GitHubActionsWorkflowRuns") &&
          variables?.after === "cursor-1",
      ),
    ).toHaveLength(1);

    fireEvent.click(screen.getByRole("combobox", { name: "Repository" }));
    fireEvent.click(screen.getByRole("option", { name: "acme/widgets" }));
    await waitFor(() =>
      expect(requestMock).toHaveBeenCalledWith(
        expect.stringContaining("query GitHubActionsWorkflowRuns"),
        expect.objectContaining({
          codebaseRepositoryId: "codebase-repository-1",
          after: null,
        }),
      ),
    );

    fireEvent.change(screen.getByRole("textbox", { name: "Branch" }), {
      target: { value: "feature/APP-42" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() =>
      expect(requestMock).toHaveBeenCalledWith(
        expect.stringContaining("branch: $branch"),
        expect.objectContaining({
          codebaseRepositoryId: "codebase-repository-1",
          branch: "feature/APP-42",
          after: null,
        }),
      ),
    );
    expect(window.location.search).toBe(
      "?repository=codebase-repository-1&scope=MINE&branch=feature%2FAPP-42",
    );

    fireEvent.click(screen.getByRole("combobox", { name: "Pipeline" }));
    fireEvent.click(screen.getByRole("option", { name: "CI" }));
    await waitFor(() =>
      expect(requestMock).toHaveBeenCalledWith(
        expect.stringContaining("workflowId: $workflowId"),
        expect.objectContaining({
          codebaseRepositoryId: "codebase-repository-1",
          branch: "feature/APP-42",
          workflowId: "workflow-1",
          after: null,
        }),
      ),
    );
    expect(window.location.search).toBe(
      "?repository=codebase-repository-1&scope=MINE&branch=feature%2FAPP-42&pipeline=workflow-1",
    );

    const filteredRow = await screen.findByRole("row", {
      name: /APP-42 Ship widgets/,
    });
    fireEvent.click(
      within(filteredRow).getByRole("button", { name: "APP-42" }),
    );
    expect(window.location.search).toBe(
      "?repository=codebase-repository-1&scope=MINE&branch=feature%2FAPP-42&pipeline=workflow-1&issue=APP-42",
    );

    fireEvent.click(screen.getByRole("checkbox", { name: "Latest only" }));
    await waitFor(() =>
      expect(requestMock).toHaveBeenCalledWith(
        expect.stringContaining("query GitHubActionsWorkflowRuns"),
        expect.objectContaining({ latestOnly: false }),
      ),
    );
    expect(window.location.search).toBe(
      "?repository=codebase-repository-1&scope=MINE&branch=feature%2FAPP-42&pipeline=workflow-1&issue=APP-42&latest=false",
    );
  });

  test("loads repository and branch filters from the URL", async () => {
    window.history.replaceState(
      null,
      "",
      "/github/actions?repository=codebase-repository-1&branch=feature%2FAPP-42&pipeline=workflow-1",
    );

    render(<ActionsPage />);

    expect(await screen.findByDisplayValue("feature/APP-42")).toBeDefined();
    await waitFor(() =>
      expect(requestMock).toHaveBeenCalledWith(
        expect.stringContaining("query GitHubActionsWorkflowRuns"),
        expect.objectContaining({
          codebaseRepositoryId: "codebase-repository-1",
          branch: "feature/APP-42",
          workflowId: "workflow-1",
          scope: "ALL",
        }),
      ),
    );
    expect(
      screen.getByRole("combobox", { name: "Pipeline" }).textContent,
    ).toContain("CI");
  });

  test("expands runs and jobs, shows steps, and retries a job", async () => {
    render(<ActionsPage />);
    const expandRun = await screen.findByRole("button", {
      name: "Show jobs for APP-42 Ship widgets",
    });
    const runRow = expandRun.closest("tr") as HTMLTableRowElement;
    fireEvent.click(runRow);
    expect(expandRun.getAttribute("aria-expanded")).toBe("true");

    const expandJob = await screen.findByRole("button", {
      name: "Show steps for test",
    });
    const pullRequestButton = within(runRow).getByRole("button", {
      name: "#17 · @mona",
    });
    fireEvent.click(pullRequestButton);
    expect(expandRun.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(expandJob);
    expect(screen.getByText("Set up job")).toBeDefined();
    expect(screen.getByText("Run tests")).toBeDefined();

    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Actions for test" }),
      { button: 0, ctrlKey: false, pointerType: "mouse" },
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "Retry" }));
    await waitFor(() =>
      expect(requestMock).toHaveBeenCalledWith(
        expect.stringContaining("RetryGitHubWorkflowJob"),
        {
          repositoryId: "repository-1",
          checkSuiteId: "check-suite-44",
          jobId: "441",
          source: "ACTIONS_PAGE",
        },
      ),
    );
  });

  test("retries a workflow run and collapses stale job details", async () => {
    render(<ActionsPage />);
    const expandRun = await screen.findByRole("button", {
      name: "Show jobs for APP-42 Ship widgets",
    });
    fireEvent.click(expandRun);
    await screen.findByRole("button", { name: "Show steps for test" });

    const runRow = screen.getByRole("row", { name: /APP-42 Ship widgets/ });
    fireEvent.pointerDown(
      within(runRow).getByRole("button", {
        name: "Actions: APP-42 Ship widgets",
      }),
      { button: 0, ctrlKey: false, pointerType: "mouse" },
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "Retry" }));
    await waitFor(() =>
      expect(requestMock).toHaveBeenCalledWith(
        expect.stringContaining("RetryGitHubPipeline"),
        {
          repositoryId: "repository-1",
          checkSuiteId: "check-suite-44",
          source: "ACTIONS_PAGE",
        },
      ),
    );
    expect(
      screen.queryByRole("button", { name: "Show steps for test" }),
    ).toBeNull();
  });

  test.each([
    ["Cancel", false],
    ["Force cancel", true],
  ])("%s stops an active workflow run", async (label, force) => {
    const defaultRequest = requestMock.getMockImplementation();
    requestMock.mockImplementation(async (query, variables) => {
      if (query.includes("query GitHubActionsWorkflowRuns")) {
        return {
          githubActionsWorkflowRuns: {
            items: [
              {
                ...run,
                status: "IN_PROGRESS",
                canRetry: false,
                retryUnavailableReason: "NOT_COMPLETED",
              },
            ],
            repositories: [
              {
                id: "codebase-repository-1",
                nameWithOwner: "acme/widgets",
                url: "https://github.com/acme/widgets",
              },
            ],
            repositoryErrors: [],
            hasNextPage: false,
            endCursor: null,
          },
        } as never;
      }
      if (query.includes("CancelGitHubActionsWorkflowRun")) {
        return { cancelGitHubActionsWorkflowRun: true } as never;
      }
      if (!defaultRequest) throw new Error("Missing default request mock");
      return defaultRequest(query, variables);
    });

    render(<ActionsPage />);
    const runRow = await screen.findByRole("row", {
      name: /APP-42 Ship widgets/,
    });
    fireEvent.pointerDown(
      within(runRow).getByRole("button", {
        name: "Actions: APP-42 Ship widgets",
      }),
      { button: 0, ctrlKey: false, pointerType: "mouse" },
    );
    fireEvent.click(screen.getByRole("menuitem", { name: label }));
    if (force) {
      expect(
        screen.getByRole("heading", {
          name: "Force cancel this workflow run?",
        }),
      ).toBeDefined();
      fireEvent.click(screen.getByRole("button", { name: "Force cancel" }));
    }

    await waitFor(() =>
      expect(requestMock).toHaveBeenCalledWith(
        expect.stringContaining("CancelGitHubActionsWorkflowRun"),
        {
          codebaseRepositoryId: "codebase-repository-1",
          workflowRunId: "44",
          force,
          source: "ACTIONS_PAGE",
        },
      ),
    );
  });
});
