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
import {
  clearMergeOperation,
  githubMergeOperationKey,
} from "./merge-operation-state";

import { PullRequestsPage } from "./pull-requests-page";

const navigation = vi.hoisted(() => ({ push: vi.fn() }));

vi.mock("@/i18n/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/i18n/navigation")>()),
  useRouter: () => navigation,
}));

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

vi.mock("@/lib/control-plane-client", () => ({
  controlPlaneSubscriptions: vi.fn(() => ({ subscribe: vi.fn(() => vi.fn()) })),
  onControlPlaneRecovery: vi.fn(() => vi.fn()),
  controlPlaneRequest: vi.fn(),
}));

const requestMock = vi.mocked(controlPlaneRequest);

class ResizeObserverMock {
  observe() {}
  unobserve() {}
  disconnect() {}
}

let intersectionCallback: IntersectionObserverCallback | null = null;
let intersectionTarget: Element | null = null;
let intersectionObserver: IntersectionObserver | null = null;

class IntersectionObserverMock {
  readonly root = null;
  readonly rootMargin = "";
  readonly thresholds = [0];

  constructor(callback: IntersectionObserverCallback) {
    intersectionCallback = callback;
    intersectionObserver = this as unknown as IntersectionObserver;
  }

  observe(target: Element) {
    intersectionTarget = target;
  }

  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
}

function intersectPaginationTrigger() {
  if (!intersectionCallback || !intersectionTarget || !intersectionObserver) {
    throw new Error("Pagination trigger is not being observed");
  }
  const bounds = intersectionTarget.getBoundingClientRect();
  intersectionCallback(
    [
      {
        boundingClientRect: bounds,
        intersectionRatio: 1,
        intersectionRect: bounds,
        isIntersecting: true,
        rootBounds: null,
        target: intersectionTarget,
        time: 0,
      },
    ],
    intersectionObserver,
  );
}

function activateTab(tab: HTMLElement) {
  fireEvent.mouseDown(tab, { button: 0, ctrlKey: false });
  fireEvent.click(tab);
}

const repository = {
  id: "local-repository-1",
  githubId: "repository-1",
  owner: "acme",
  name: "widgets",
  nameWithOwner: "acme/widgets",
  url: "https://github.com/acme/widgets",
  jiraKeyRegex: String.raw`\b([A-Z]+-\d+)\b`,
};

const pullRequest = {
  id: "pull-request-1",
  number: 17,
  title: "APP-42 Add the API",
  url: "https://github.com/acme/widgets/pull/17",
  otherAuthorUsername: null,
  repositoryGithubId: "repository-1",
  repositoryNameWithOwner: "acme/widgets",
  repositoryUrl: "https://github.com/acme/widgets",
  labels: ["backend", "ready"],
  jiraKey: "APP-42",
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
  unresolvedReviewThreadCount: 2,
  state: "OPEN",
  headRefName: "feature/app-42",
  worktreeId: null as string | null,
  worktreeHighlightColor: null as string | null,
  createdAt: "2026-07-17T12:00:00.000Z",
};

Object.defineProperties(HTMLElement.prototype, {
  hasPointerCapture: { configurable: true, value: () => false },
  releasePointerCapture: { configurable: true, value: () => undefined },
  scrollIntoView: { configurable: true, value: () => undefined },
  setPointerCapture: { configurable: true, value: () => undefined },
});

beforeEach(() => {
  navigation.push.mockReset();
  global.ResizeObserver = ResizeObserverMock;
  global.IntersectionObserver =
    IntersectionObserverMock as unknown as typeof IntersectionObserver;
  intersectionCallback = null;
  intersectionTarget = null;
  intersectionObserver = null;
  window.history.replaceState(null, "", "/github/pull-requests");
});

afterEach(() => {
  cleanup();
  requestMock.mockReset();
  clearMergeOperation(githubMergeOperationKey(pullRequest));
});

function configureRequests() {
  requestMock.mockImplementation(async (query, variables) => {
    if (
      query.includes("GitHubPageConfiguration") ||
      query.includes("GitHubPageRepositories")
    ) {
      return {
        githubSettings: {
          tokenConfigured: true,
          defaultJiraKeyRegex: String.raw`\b([A-Z][A-Z0-9_]*-\d+)\b`,
          updatedAt: new Date(0).toISOString(),
        },
        githubRepositories: [repository],
      } as never;
    }
    if (query.includes("query GitHubPullRequests")) {
      const filter = String(variables?.state ?? "OPEN") as
        "ALL" | "OPEN" | "CLOSED" | "MERGED";
      const state = filter === "ALL" ? "OPEN" : filter;
      const item = { ...pullRequest, state };
      const after = variables?.after;
      return {
        githubPullRequests: {
          items: after
            ? [
                {
                  ...item,
                  id: "pull-request-older",
                  number: 16,
                  title: "Older merged pull request",
                  createdAt: "2026-07-16T12:00:00.000Z",
                },
              ]
            : variables?.scope === "REVIEW_REQUESTED"
              ? [
                  {
                    ...item,
                    id: "review-1",
                    title: "Review this",
                    otherAuthorUsername: "mona",
                  },
                ]
              : [item],
          truncated: false,
          hasNextPage: !after,
          endCursor: after ? null : "cursor-1",
        },
      } as never;
    }
    if (query.includes("GitHubAvailableRepositories")) {
      return {
        githubAvailableRepositories: {
          items: [
            {
              githubId: "repository-2",
              nameWithOwner: "acme/platform",
              url: "https://github.com/acme/platform",
              isPrivate: true,
              managed: false,
            },
          ],
          hasNextPage: false,
          endCursor: null,
        },
      } as never;
    }
    if (query.includes("AddGitHubRepository")) {
      return {
        addGitHubRepository: [
          repository,
          {
            ...repository,
            id: "local-repository-2",
            githubId: "repository-2",
            name: "platform",
            nameWithOwner: "acme/platform",
            url: "https://github.com/acme/platform",
          },
        ],
      } as never;
    }
    if (query.includes("SaveDefaultGitHubJiraKeyRegex")) {
      return {
        saveGitHubSettings: {
          tokenConfigured: true,
          defaultJiraKeyRegex: String(
            (variables?.input as { defaultJiraKeyRegex?: string })
              ?.defaultJiraKeyRegex,
          ),
          updatedAt: new Date().toISOString(),
        },
      } as never;
    }
    if (query.includes("GitHubPullRequestMergeOptions")) {
      return {
        githubPullRequestMergeOptions: {
          availableMethods: ["SQUASH"],
          commitEmails: [],
          defaultCommitEmail: null,
          defaultCommitHeadline: pullRequest.title,
          defaultCommitBody: "",
          canMerge: true,
          blockedReason: null,
        },
      } as never;
    }
    if (query.includes("RetryGitHubPipeline")) {
      return {
        retryGitHubPipeline: {
          ...pullRequest.pipelines[0],
          status: "QUEUED",
          canRetry: false,
        },
      } as never;
    }
    if (query.includes("query JiraTicket")) {
      throw new Error("Jira is not configured in this test");
    }
    throw new Error(`Unexpected operation: ${query}`);
  });
}

describe("PullRequestsPage", () => {
  test("shows a background merge in the actions trigger and menu and clears progress on failure", async () => {
    configureRequests();
    const configuredRequest = requestMock.getMockImplementation()!;
    let rejectMerge!: (reason: Error) => void;
    const pendingMerge = new Promise<never>((_resolve, reject) => {
      rejectMerge = reject;
    });
    requestMock.mockImplementation(async (...args) =>
      args[0].includes("mutation MergeGitHubPullRequest")
        ? pendingMerge
        : configuredRequest(...args),
    );
    render(<PullRequestsPage />);
    const row = await screen.findByRole("row", {
      name: /APP-42 Add the API/,
    });
    const trigger = within(row).getByRole("button", {
      name: "Actions: #17",
    });
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(screen.getByRole("menuitem", { name: "Merge" }));
    await screen.findByDisplayValue(pullRequest.title);
    fireEvent.click(screen.getByRole("button", { name: "Merge pull request" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Continue in background" }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(trigger.getAttribute("aria-busy")).toBe("true");
    expect(trigger.querySelector('[data-slot="spinner"]')).not.toBeNull();

    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    const progress = screen.getByRole("menuitem", { name: "Merging…" });
    expect(progress.getAttribute("aria-busy")).toBe("true");
    expect(progress.querySelector('[data-slot="spinner"]')).not.toBeNull();
    fireEvent.click(progress);
    fireEvent.click(
      await screen.findByRole("button", { name: "Continue in background" }),
    );
    await act(async () =>
      rejectMerge(new Error("The reviewed commit changed")),
    );
    expect(trigger.getAttribute("aria-busy")).toBe("false");
    expect(trigger.querySelector('[data-slot="spinner"]')).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(
      within(row).getByRole("button", { name: "Merge needs attention" }),
    ).toBeDefined();
    expect(
      requestMock.mock.calls.filter(([query]) =>
        query.includes("mutation MergeGitHubPullRequest"),
      ),
    ).toHaveLength(1);
  });

  test.each(["mouse", "keyboard"])(
    "opens and uses the merge dialog from the %s menu without navigating to the pull request",
    async (activation) => {
      configureRequests();
      render(<PullRequestsPage />);
      const row = await screen.findByRole("row", {
        name: /APP-42 Add the API/,
      });
      const trigger = within(row).getByRole("button", {
        name: "Actions: #17",
      });
      fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
      fireEvent.click(trigger);
      const merge = screen.getByRole("menuitem", { name: "Merge" });
      if (activation === "keyboard") fireEvent.keyDown(merge, { key: "Enter" });
      else fireEvent.click(merge);
      expect(navigation.push).not.toHaveBeenCalled();

      const dialog = await screen.findByRole("dialog");
      const title = await within(dialog).findByDisplayValue(pullRequest.title);
      fireEvent.click(title);
      fireEvent.change(title, { target: { value: "Updated merge title" } });
      fireEvent.click(
        within(dialog).getByRole("heading", { name: "Merge pull request" }),
      );
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(navigation.push).not.toHaveBeenCalled();

      fireEvent.click(row);
      expect(navigation.push).toHaveBeenCalledExactlyOnceWith(
        "/github/pull-requests/acme/widgets/17",
      );
    },
  );

  test("filters Mine and Review requests by repository without changing their scope or mixing pagination", async () => {
    configureRequests();
    render(<PullRequestsPage />);
    await screen.findByText(pullRequest.title);
    const filter = screen.getByRole("combobox", { name: "Repository" });
    expect(filter.textContent).toBe("All repositories");
    fireEvent.click(filter);
    fireEvent.change(
      await screen.findByRole("combobox", { name: "Search repositories" }),
      { target: { value: "widgets" } },
    );
    fireEvent.click(
      await screen.findByRole("option", { name: "acme/widgets" }),
    );
    await waitFor(() =>
      expect(requestMock).toHaveBeenCalledWith(
        expect.stringContaining("query GitHubPullRequests"),
        expect.objectContaining({
          scope: "MINE",
          repositoryId: repository.id,
          after: null,
        }),
      ),
    );
    await waitFor(() => expect(intersectionTarget).not.toBeNull());
    act(() => intersectPaginationTrigger());
    await screen.findByText("Older merged pull request");
    expect(requestMock).toHaveBeenCalledWith(
      expect.stringContaining("query GitHubPullRequests"),
      expect.objectContaining({
        scope: "MINE",
        repositoryId: repository.id,
        after: "cursor-1",
      }),
    );
    activateTab(screen.getByRole("tab", { name: "Review requests" }));
    await screen.findByText("Review this");
    expect(
      screen.getByRole("link", { name: "#17 · @mona" }).getAttribute("href"),
    ).toBe("/github/pull-requests/acme/widgets/17");
    expect(filter.textContent).toBe("acme/widgets");
    expect(requestMock).toHaveBeenCalledWith(
      expect.stringContaining("query GitHubPullRequests"),
      expect.objectContaining({
        scope: "REVIEW_REQUESTED",
        repositoryId: repository.id,
        after: null,
      }),
    );
    fireEvent.click(filter);
    fireEvent.click(
      await screen.findByRole("option", { name: "All repositories" }),
    );
    await waitFor(() =>
      expect(requestMock).toHaveBeenCalledWith(
        expect.stringContaining("query GitHubPullRequests"),
        expect.objectContaining({
          scope: "REVIEW_REQUESTED",
          repositoryId: null,
          after: null,
        }),
      ),
    );
    activateTab(screen.getByRole("tab", { name: "Mine" }));
    expect(filter.textContent).toBe("All repositories");
    expect(screen.queryByText("Older merged pull request")).toBeNull();
  });

  test("does not retry pull-request loading after an error", async () => {
    requestMock.mockImplementation(async (query) => {
      if (
        query.includes("GitHubPageConfiguration") ||
        query.includes("GitHubPageRepositories")
      ) {
        return {
          githubSettings: {
            tokenConfigured: true,
            defaultJiraKeyRegex: String.raw`\b([A-Z][A-Z0-9_]*-\d+)\b`,
            updatedAt: new Date(0).toISOString(),
          },
          githubRepositories: [repository],
        } as never;
      }
      if (query.includes("query GitHubPullRequests")) {
        throw new Error("Pull requests unavailable");
      }
      throw new Error(`Unexpected operation: ${query}`);
    });

    render(<PullRequestsPage />);

    expect(await screen.findByText("Pull requests unavailable")).toBeDefined();
    await act(() => new Promise((resolve) => window.setTimeout(resolve, 25)));
    expect(
      requestMock.mock.calls.filter(([query]) =>
        query.includes("query GitHubPullRequests"),
      ),
    ).toHaveLength(1);
  });

  test("loads another tab after a pull-request page error", async () => {
    requestMock.mockImplementation(async (query, variables) => {
      if (
        query.includes("GitHubPageConfiguration") ||
        query.includes("GitHubPageRepositories")
      ) {
        return {
          githubSettings: {
            tokenConfigured: true,
            defaultJiraKeyRegex: String.raw`\b([A-Z][A-Z0-9_]*-\d+)\b`,
            updatedAt: new Date(0).toISOString(),
          },
          githubRepositories: [repository],
        } as never;
      }
      if (query.includes("query GitHubPullRequests")) {
        if (variables?.scope === "MINE") {
          throw new Error("Mine unavailable");
        }
        return {
          githubPullRequests: {
            items: [{ ...pullRequest, id: "review-1", title: "Review this" }],
            truncated: false,
            hasNextPage: false,
            endCursor: null,
          },
        } as never;
      }
      throw new Error(`Unexpected operation: ${query}`);
    });

    render(<PullRequestsPage />);

    expect(await screen.findByText("Mine unavailable")).toBeDefined();
    activateTab(screen.getByRole("tab", { name: "Review requests" }));
    expect(await screen.findByText("Review this")).toBeDefined();
    expect(screen.queryByText("Mine unavailable")).toBeNull();

    activateTab(screen.getByRole("tab", { name: "Mine" }));
    expect(await screen.findByText("Mine unavailable")).toBeDefined();
    expect(
      requestMock.mock.calls.filter(
        ([query, variables]) =>
          query.includes("query GitHubPullRequests") &&
          variables?.scope === "MINE",
      ),
    ).toHaveLength(1);
  });

  test("tints the row of a pull request whose worktree has a highlight", async () => {
    requestMock.mockImplementation(async (query) => {
      if (
        query.includes("GitHubPageConfiguration") ||
        query.includes("GitHubPageRepositories")
      ) {
        return {
          githubSettings: {
            tokenConfigured: true,
            defaultJiraKeyRegex: String.raw`\b([A-Z][A-Z0-9_]*-\d+)\b`,
            updatedAt: new Date(0).toISOString(),
          },
          githubRepositories: [repository],
        } as never;
      }
      if (query.includes("query GitHubPullRequests")) {
        return {
          githubPullRequests: {
            items: [
              {
                ...pullRequest,
                worktreeId: "worktree-1",
                worktreeHighlightColor: "violet",
              },
            ],
            truncated: false,
            hasNextPage: false,
            endCursor: null,
          },
        } as never;
      }
      throw new Error(`Unexpected operation: ${query}`);
    });

    render(<PullRequestsPage />);

    const row = (
      await screen.findByRole("link", { name: "APP-42 Add the API" })
    ).closest("tr") as HTMLTableRowElement;
    expect(row.className).toContain("bg-violet-500/10");
    const cells = within(row).getAllByRole("cell");
    expect(cells[0]?.className).toContain(
      "shadow-[inset_4px_0_0_var(--color-violet-500)]",
    );
  });

  test("leaves the row untinted when the pull request has no linked worktree", async () => {
    configureRequests();

    render(<PullRequestsPage />);

    const row = (
      await screen.findByRole("link", { name: "APP-42 Add the API" })
    ).closest("tr") as HTMLTableRowElement;
    expect(row.className).not.toContain("bg-violet-500/10");
    const cells = within(row).getAllByRole("cell");
    expect(cells[0]?.className).not.toContain("shadow-[inset");
  });

  test("preserves updated ordering when creation dates interleave", async () => {
    requestMock.mockImplementation(async (query) => {
      if (
        query.includes("GitHubPageConfiguration") ||
        query.includes("GitHubPageRepositories")
      ) {
        return {
          githubSettings: {
            tokenConfigured: true,
            defaultJiraKeyRegex: String.raw`\b([A-Z][A-Z0-9_]*-\d+)\b`,
            updatedAt: new Date(0).toISOString(),
          },
          githubRepositories: [repository],
        } as never;
      }
      if (query.includes("query GitHubPullRequests")) {
        return {
          githubPullRequests: {
            items: [
              { ...pullRequest, title: "First by update" },
              {
                ...pullRequest,
                id: "pull-request-2",
                number: 16,
                title: "Second by update",
                createdAt: "2026-07-16T12:00:00.000Z",
              },
              {
                ...pullRequest,
                id: "pull-request-3",
                number: 15,
                title: "Third by update",
              },
            ],
            truncated: false,
            hasNextPage: false,
            endCursor: null,
          },
        } as never;
      }
      throw new Error(`Unexpected operation: ${query}`);
    });

    render(<PullRequestsPage />);

    const firstRow = (await screen.findByRole("row", {
      name: /First by update/,
    })) as HTMLTableRowElement;
    const secondRow = screen.getByRole("row", {
      name: /Second by update/,
    }) as HTMLTableRowElement;
    const thirdRow = screen.getByRole("row", {
      name: /Third by update/,
    }) as HTMLTableRowElement;
    expect(firstRow.rowIndex).toBeLessThan(secondRow.rowIndex);
    expect(secondRow.rowIndex).toBeLessThan(thirdRow.rowIndex);
    expect(screen.getAllByText("Friday, July 17, 2026")).toHaveLength(2);
  });

  test("renders pull request fields, loads tabs lazily, refreshes, and routes clicks correctly", async () => {
    configureRequests();
    render(<PullRequestsPage />);

    expect(await screen.findByRole("tab", { name: "Mine" })).toBeDefined();
    expect(screen.getByRole("tab", { name: "Review requests" })).toBeDefined();
    expect(screen.getByRole("tab", { name: "Repositories" })).toBeDefined();
    expect(
      await screen.findByRole("columnheader", { name: "Ticket" }),
    ).toBeDefined();

    const title = await screen.findByRole("link", {
      name: "APP-42 Add the API",
    });
    const row = title.closest("tr");
    expect(row).not.toBeNull();
    const cells = within(row as HTMLTableRowElement).getAllByRole("cell");
    expect(cells[0]?.textContent).toBe("#17");
    const numberBadge = within(cells[0] as HTMLTableCellElement).getByRole(
      "link",
      { name: "#17" },
    );
    expect(numberBadge.className).toContain("rounded-4xl");
    expect(
      within(cells[1] as HTMLTableCellElement).getByText("APP-42 Add the API"),
    ).toBeDefined();
    expect(
      within(cells[1] as HTMLTableCellElement).getByText("acme/widgets"),
    ).toBeDefined();
    expect(
      within(cells[1] as HTMLTableCellElement).queryByText("Open"),
    ).toBeNull();
    expect(
      within(cells[7] as HTMLTableCellElement).getByText("Open"),
    ).toBeDefined();
    expect(
      within(row as HTMLTableRowElement).getByText("backend"),
    ).toBeDefined();
    expect(
      within(row as HTMLTableRowElement).getByRole("button", {
        name: /Passed/,
      }).className,
    ).toContain("bg-emerald-500/10");
    expect(
      within(row as HTMLTableRowElement).getByText("Approved").className,
    ).toContain("bg-emerald-500/10");
    expect(
      within(row as HTMLTableRowElement)
        .getByRole("link", { name: "View 2 open comments" })
        .getAttribute("href"),
    ).toBe("/github/comments?pullRequest=acme%2Fwidgets%2317");
    const jiraBadge = within(row as HTMLTableRowElement).getByRole("button", {
      name: "APP-42",
    });
    for (const className of ["rounded-4xl", "px-2", "py-0.5", "text-xs"]) {
      expect(jiraBadge.className).toContain(className);
    }
    expect(jiraBadge.className).toContain("hover:bg-primary/80");

    fireEvent.pointerDown(
      within(row as HTMLTableRowElement).getByRole("button", {
        name: "Actions: #17",
      }),
      { button: 0, ctrlKey: false, pointerType: "mouse" },
    );
    expect(
      screen.getByRole("menuitem", { name: "Details" }).getAttribute("href"),
    ).toBe("/github/pull-requests/acme/widgets/17");
    expect(
      screen
        .getByRole("menuitem", { name: "Open in GitHub" })
        .getAttribute("href"),
    ).toBe(pullRequest.url);
    fireEvent.click(screen.getByRole("menuitem", { name: "Merge" }));
    expect(
      await screen.findByRole("heading", { name: "Merge pull request" }),
    ).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(title.getAttribute("href")).toBe(
      "/github/pull-requests/acme/widgets/17",
    );
    expect(
      within(row as HTMLTableRowElement).getByText("feature/app-42"),
    ).toBeDefined();

    fireEvent.pointerDown(
      within(row as HTMLTableRowElement).getByRole("button", {
        name: /Passed/,
      }),
      { button: 0, ctrlKey: false, pointerType: "mouse" },
    );
    expect(await screen.findByText("CI")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(requestMock).toHaveBeenCalledWith(
        expect.stringContaining("RetryGitHubPipeline"),
        {
          repositoryId: "repository-1",
          checkSuiteId: "check-suite-1",
          source: "PULL_REQUESTS_PAGE",
        },
      ),
    );
    fireEvent.keyDown(document, { key: "Escape" });

    activateTab(screen.getByRole("tab", { name: "Review requests" }));
    await screen.findByText("Review this");
    expect(requestMock).toHaveBeenCalledWith(
      expect.stringContaining("query GitHubPullRequests"),
      {
        scope: "REVIEW_REQUESTED",
        repositoryId: null,
        state: "OPEN",
        first: 25,
        after: null,
      },
    );

    const callsBeforeRefresh = requestMock.mock.calls.filter(([query]) =>
      String(query).includes("query GitHubPullRequests"),
    ).length;
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() =>
      expect(
        requestMock.mock.calls.filter(([query]) =>
          String(query).includes("query GitHubPullRequests"),
        ).length,
      ).toBeGreaterThan(callsBeforeRefresh),
    );

    activateTab(screen.getByRole("tab", { name: "Repositories" }));
    expect(
      (await screen.findByRole("combobox", { name: "Repository" })).textContent,
    ).toContain("acme/widgets");
    await waitFor(() =>
      expect(requestMock).toHaveBeenCalledWith(
        expect.stringContaining("query GitHubPullRequests"),
        {
          scope: "REPOSITORY",
          repositoryId: "local-repository-1",
          state: "OPEN",
          first: 25,
          after: null,
        },
      ),
    );
    activateTab(screen.getByRole("tab", { name: "Review requests" }));

    const reviewRow = (await screen.findByText("Review this")).closest("tr");
    expect(reviewRow).not.toBeNull();
    fireEvent.click(
      within(reviewRow as HTMLTableRowElement).getByRole("button", {
        name: "APP-42",
      }),
    );
    expect(new URLSearchParams(window.location.search).get("issue")).toBe(
      "APP-42",
    );
  });

  test("switches all states and infinitely paginates merged pull requests", async () => {
    configureRequests();
    render(<PullRequestsPage />);

    const stateFilter = await screen.findByRole("combobox", {
      name: "Pull request state",
    });
    expect(stateFilter.textContent).toContain("Open");
    let pullRequestRow = await screen.findByRole("row", {
      name: /APP-42 Add the API/,
    });
    fireEvent.pointerDown(
      within(pullRequestRow).getByRole("button", { name: "Actions: #17" }),
      { button: 0, ctrlKey: false, pointerType: "mouse" },
    );
    expect(screen.getByRole("menuitem", { name: "Merge" })).toBeDefined();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    fireEvent.pointerDown(stateFilter, {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByRole("option", { name: "Closed" }));
    await waitFor(() =>
      expect(requestMock).toHaveBeenCalledWith(
        expect.stringContaining("query GitHubPullRequests"),
        {
          scope: "MINE",
          repositoryId: null,
          state: "CLOSED",
          first: 25,
          after: null,
        },
      ),
    );
    expect((await screen.findAllByText("Closed")).length).toBeGreaterThan(0);
    pullRequestRow = screen.getByRole("row", { name: /APP-42 Add the API/ });
    fireEvent.pointerDown(
      within(pullRequestRow).getByRole("button", { name: "Actions: #17" }),
      { button: 0, ctrlKey: false, pointerType: "mouse" },
    );
    expect(screen.queryByRole("menuitem", { name: "Merge" })).toBeNull();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    fireEvent.pointerDown(stateFilter, {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByRole("option", { name: "Merged" }));
    await waitFor(() =>
      expect(requestMock).toHaveBeenCalledWith(
        expect.stringContaining("query GitHubPullRequests"),
        {
          scope: "MINE",
          repositoryId: null,
          state: "MERGED",
          first: 25,
          after: null,
        },
      ),
    );
    expect((await screen.findAllByText("Merged")).length).toBeGreaterThan(0);
    pullRequestRow = screen.getByRole("row", { name: /APP-42 Add the API/ });
    fireEvent.pointerDown(
      within(pullRequestRow).getByRole("button", { name: "Actions: #17" }),
      { button: 0, ctrlKey: false, pointerType: "mouse" },
    );
    expect(screen.queryByRole("menuitem", { name: "Merge" })).toBeNull();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    act(() => {
      intersectPaginationTrigger();
      intersectPaginationTrigger();
    });
    expect(await screen.findByText("Older merged pull request")).toBeDefined();
    const newestDaySeparator = screen.getByText("Friday, July 17, 2026");
    const olderDaySeparator = screen.getByText("Thursday, July 16, 2026");
    expect(newestDaySeparator.closest("td")?.colSpan).toBe(9);
    expect(olderDaySeparator.closest("td")?.colSpan).toBe(9);
    expect(
      requestMock.mock.calls.filter(
        ([query, variables]) =>
          String(query).includes("query GitHubPullRequests") &&
          variables?.state === "MERGED" &&
          variables.after === "cursor-1",
      ),
    ).toHaveLength(1);

    fireEvent.pointerDown(stateFilter, {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByRole("option", { name: "All" }));
    await waitFor(() =>
      expect(requestMock).toHaveBeenCalledWith(
        expect.stringContaining("query GitHubPullRequests"),
        {
          scope: "MINE",
          repositoryId: null,
          state: "ALL",
          first: 25,
          after: null,
        },
      ),
    );
    expect(stateFilter.textContent).toContain("All");
    pullRequestRow = await screen.findByRole("row", {
      name: /APP-42 Add the API/,
    });
    fireEvent.pointerDown(
      within(pullRequestRow).getByRole("button", { name: "Actions: #17" }),
      { button: 0, ctrlKey: false, pointerType: "mouse" },
    );
    expect(screen.getByRole("menuitem", { name: "Merge" })).toBeDefined();
  });

  test("saves shared merge defaults and reloads them in Manage", async () => {
    configureRequests();
    const original = requestMock.getMockImplementation()!;
    requestMock.mockImplementation(async (query, variables, ...rest) => {
      if (query.includes("SaveGitHubMergeDefaults"))
        return {
          saveGitHubSettings: {
            tokenConfigured: true,
            defaultJiraKeyRegex: "APP",
            updatedAt: new Date(1).toISOString(),
            ...(variables?.input as object),
          },
        } as never;
      return original(query, variables, ...rest);
    });
    render(<PullRequestsPage />);
    await screen.findByRole("tab", { name: "Mine" });
    fireEvent.click(screen.getByRole("button", { name: "Manage" }));
    await screen.findByText("acme/platform");
    expect(
      screen
        .getByRole("checkbox", {
          name: "Delete eligible worktrees after merge by default",
        })
        .getAttribute("aria-checked"),
    ).toBe("false");
    fireEvent.pointerDown(
      screen.getByRole("combobox", { name: "Default merge method" }),
      { button: 0, ctrlKey: false, pointerType: "mouse" },
    );
    fireEvent.click(
      await screen.findByRole("option", { name: "Rebase and merge" }),
    );
    fireEvent.pointerDown(
      screen.getByRole("combobox", { name: "Default commit description" }),
      { button: 0, ctrlKey: false, pointerType: "mouse" },
    );
    fireEvent.click(await screen.findByRole("option", { name: "Empty" }));
    fireEvent.click(
      screen.getByRole("checkbox", {
        name: "Move linked Jira tickets to done by default",
      }),
    );
    fireEvent.click(
      screen.getByRole("checkbox", {
        name: "Delete eligible worktrees after merge by default",
      }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Save merge defaults" }),
    );
    await waitFor(() =>
      expect(requestMock).toHaveBeenCalledWith(
        expect.stringContaining("SaveGitHubMergeDefaults"),
        {
          input: {
            defaultMergeMethod: "REBASE",
            emptyMergeCommitDescription: true,
            defaultMoveTicketToDone: true,
            defaultDeleteWorktree: true,
          },
        },
      ),
    );
    await waitFor(() =>
      expect(
        screen.getByRole("combobox", { name: "Default merge method" })
          .textContent,
      ).toContain("Rebase and merge"),
    );
    expect(
      screen
        .getByRole("checkbox", {
          name: "Delete eligible worktrees after merge by default",
        })
        .getAttribute("aria-checked"),
    ).toBe("true");
  });

  test("browses repositories and supports exact owner/name entry", async () => {
    configureRequests();
    render(<PullRequestsPage />);
    await screen.findByRole("tab", { name: "Mine" });

    fireEvent.click(screen.getByRole("button", { name: "Manage" }));
    expect(await screen.findByText("acme/platform")).toBeDefined();
    expect(screen.getByText("Private repository")).toBeDefined();
    fireEvent.change(
      screen.getByRole("textbox", { name: "Search available repositories" }),
      { target: { value: "missing" } },
    );
    expect(screen.queryByText("acme/platform")).toBeNull();
    fireEvent.change(
      screen.getByRole("textbox", { name: "Search available repositories" }),
      { target: { value: "platform" } },
    );
    expect(screen.getByText("acme/platform")).toBeDefined();

    fireEvent.change(screen.getByLabelText("Default ticket key regex (RE2)"), {
      target: { value: String.raw`\A(?P<key>[A-Z]+-\d+)\z` },
    });
    fireEvent.click(
      screen.getByRole("button", {
        name: "Save default ticket key regex",
      }),
    );
    await waitFor(() =>
      expect(requestMock).toHaveBeenCalledWith(
        expect.stringContaining("SaveDefaultGitHubJiraKeyRegex"),
        {
          input: {
            defaultJiraKeyRegex: String.raw`\A(?P<key>[A-Z]+-\d+)\z`,
          },
        },
      ),
    );

    activateTab(screen.getByRole("tab", { name: "Enter manually" }));
    fireEvent.change(screen.getByLabelText("Repository owner/name"), {
      target: { value: "acme/platform" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add repository" }));

    await waitFor(() =>
      expect(requestMock).toHaveBeenCalledWith(
        expect.stringContaining("AddGitHubRepository"),
        expect.objectContaining({
          input: expect.objectContaining({ nameWithOwner: "acme/platform" }),
        }),
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    activateTab(await screen.findByRole("tab", { name: "Repositories" }));
    const repositoryPicker = await screen.findByRole("combobox", {
      name: "Repository",
    });
    fireEvent.click(repositoryPicker);
    expect(
      await screen.findByRole("option", { name: "acme/platform" }),
    ).toBeDefined();
  });
});
