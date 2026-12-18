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

import {
  controlPlaneRequest,
  controlPlaneSubscriptions,
} from "@/lib/control-plane-client";

import { ActionCenterPage } from "./action-center-page";
import { ActionCenterProvider } from "./action-center-provider";
import { MiniActionCenter } from "./mini-action-center";

vi.mock("@/lib/control-plane-client", () => ({
  controlPlaneRequest: vi.fn(),
  onControlPlaneRecovery: vi.fn(() => () => undefined),
  controlPlaneSubscriptions: vi.fn(),
  onControlPlaneConnected: vi.fn(() => vi.fn()),
}));

const request = vi.mocked(controlPlaneRequest);
const subscriptions = vi.mocked(controlPlaneSubscriptions);
let dismissedUnrun = false;

const question = {
  key: "PLAN:plan-1",
  resourceKind: "PLAN",
  reason: "QUESTION",
  resourceId: "plan-1",
  href: "/ai/plans/plan-1",
  displayNumber: 4,
  label: "Choose the implementation approach.",
  summary: "aide · feature/AIDE-101",
  status: "IN_PROGRESS",
  phase: "WAITING_FOR_ANSWER",
  error: null,
  createdAt: "2026-07-26T10:00:00.000Z",
  updatedAt: "2026-07-26T12:00:00.000Z",
  worktree: {
    id: "worktree-1",
    folder: "/Users/dev/Repositories/projects/feature-aide",
    relativePath: "projects/feature-aide",
    branch: "feature/AIDE-101",
    highlightColor: "blue",
  },
  questionBatches: [
    {
      id: "batch-1",
      sourceKind: null,
      createdAt: "2026-07-26T12:00:00.000Z",
      questions: [
        {
          id: "question-1",
          position: 0,
          header: "Approach",
          prompt: "Which approach should be used?",
          multiSelect: false,
          allowCustom: true,
          options: [
            {
              id: "recommended",
              position: 0,
              label: "Recommended",
              description: "Use the shared provider.",
            },
            {
              id: "separate",
              position: 1,
              label: "Separate feeds",
              description: null,
            },
          ],
        },
      ],
    },
  ],
  buildRun: null,
  failureFingerprint: null,
  dismissalFingerprint: null,
};

const workflowQuestion = {
  ...question,
  key: "WORKFLOW:workflow-1",
  resourceKind: "WORKFLOW",
  resourceId: "workflow-1",
  href: "/dashboard/workflows/runs/workflow-1",
  displayNumber: 8,
  label: "Deploy application",
  summary: "WORKTREE:worktree-1",
  questionBatches: [
    {
      ...question.questionBatches[0],
      id: "workflow-batch-1",
      sourceKind: "HUMAN_CONFIRM",
      questions: [
        {
          ...question.questionBatches[0].questions[0],
          id: "workflow-question-1",
          header: "Deployment",
          prompt: "Deploy now?",
          allowCustom: false,
          options: [
            { id: "confirm", position: 0, label: "Confirm", description: null },
            { id: "cancel", position: 1, label: "Cancel", description: null },
          ],
        },
      ],
    },
  ],
};

const failed = {
  ...question,
  key: "BUILD:build-failed",
  resourceKind: "BUILD",
  reason: "FAILED",
  resourceId: "build-failed",
  href: "/dashboard/builds/build-failed",
  displayNumber: null,
  label: "Debug",
  summary: "aide · feature/AIDE-101",
  status: "FAILED",
  phase: null,
  error: "xcodebuild failed",
  questionBatches: [],
  worktree: null,
  failureFingerprint: "BUILD:build-failed:0:2026-07-26T12:00:00.000Z",
};

const active = {
  ...question,
  key: "SESSION:session-active",
  resourceKind: "SESSION",
  reason: "ACTIVE",
  resourceId: "session-active",
  href: "/ai/sessions/session-active",
  displayNumber: 9,
  label: "Continue implementation.",
  status: "QUEUED",
  phase: "WAITING_FOR_WORKTREE",
  questionBatches: [],
};

const unrun = {
  ...question,
  key: "BUILD:build-unrun",
  resourceKind: "BUILD",
  reason: "UNRUN_BUILD",
  resourceId: "build-unrun",
  href: "/dashboard/builds/build-unrun",
  displayNumber: null,
  label: "Debug runnable build",
  status: "SUCCEEDED",
  phase: null,
  questionBatches: [],
  buildRun: {
    buildId: "build-unrun",
    destinationType: "SIMULATOR",
    preferredDestination: {
      type: "SIMULATOR",
      id: "SIM-1",
      name: "iPhone 17 Pro",
      platform: "iOS",
      osVersion: "27.0",
      state: "Booted",
    },
  },
  dismissalFingerprint: "BUILD:build-unrun:UNRUN_BUILD",
};

const page = {
  items: [question, workflowQuestion, failed, unrun, active],
  nextCursor: null,
  totalCount: 5,
  needsAttentionCount: 4,
  activeCount: 1,
};

/** The shell reads both surfaces in one request; paging reads one. */
const both = <T,>(view: T) => ({
  full: view,
  sidebar: view,
  actionCenter: view,
});

beforeEach(() => {
  vi.clearAllMocks();
  dismissedUnrun = false;
  subscriptions.mockReturnValue({
    subscribe: vi.fn(() => vi.fn()),
  } as never);
  request.mockImplementation(async (query) => {
    const operation = String(query);
    if (operation.includes("query WorktreeMergeBatches"))
      return { worktreeMergeBatches: [] } as never;
    if (operation.includes("query WorktreeMergeCandidates"))
      return { worktreeMergeCandidates: [] } as never;
    if (operation.includes("query ActionCenter")) {
      return both(
        dismissedUnrun
          ? {
              ...page,
              items: page.items.filter(
                ({ resourceId }) => resourceId !== "build-unrun",
              ),
              totalCount: page.totalCount - 1,
              needsAttentionCount: page.needsAttentionCount - 1,
            }
          : page,
      ) as never;
    }
    if (operation.includes("AnswerActionCenterRunQuestion")) {
      return {
        answerRunQuestion: { id: "plan-1", status: "IN_PROGRESS" },
      } as never;
    }
    if (operation.includes("AnswerActionCenterWorkflowQuestion")) {
      return {
        answerWorkflowQuestion: { id: "workflow-1", status: "RUNNING" },
      } as never;
    }
    if (operation.includes("AcknowledgeActionCenterItem")) {
      return { acknowledgeActionCenterItem: true } as never;
    }
    if (operation.includes("DismissActionCenterItem")) {
      dismissedUnrun = true;
      return { dismissActionCenterItem: true } as never;
    }
    throw new Error(`Unexpected operation: ${operation}`);
  });
});

afterEach(cleanup);

function renderPage() {
  return render(
    <ActionCenterProvider>
      <ActionCenterPage />
    </ActionCenterProvider>,
  );
}

describe("ActionCenterPage", () => {
  test("opens the full queue's Bulk Merge dialog even with no requests on the current page", async () => {
    renderPage();
    await screen.findByRole("link", { name: "Plan #4" });
    const merge = screen.getByRole("button", { name: "Bulk Merge" });
    expect(merge.nextElementSibling).toBe(
      screen.getByRole("button", { name: "Refresh Pull Requests" }),
    );
    expect(
      request.mock.calls.some(([query]) =>
        query.includes("WorktreeMergeCandidates"),
      ),
    ).toBe(false);
    fireEvent.click(merge);
    const dialog = within(screen.getByRole("dialog", { name: "Bulk Merge" }));
    expect(dialog.getByText(/from all Action Center pages/)).toBeDefined();
    await dialog.findByText(
      /No pull requests or merge requests in Action Center/,
    );
    for (const name of ["worktreeMergeBatches", "worktreeMergeCandidates"]) {
      expect(request).toHaveBeenCalledWith(
        expect.stringContaining(`${name}(surface: $surface`),
        { surface: "ACTION_CENTER", appId: null, agentId: null },
        expect.anything(),
      );
    }
  });

  test("renders prioritized items with resource and worktree links", async () => {
    renderPage();

    const planLink = await screen.findByRole("link", { name: "Plan #4" });
    expect(
      screen.getByRole("heading", { name: "Action Center" }),
    ).toBeDefined();
    expect(planLink.getAttribute("href")).toBe("/ai/plans/plan-1");
    expect(
      screen
        .getAllByRole("link", { name: /feature-aide/ })[0]
        ?.getAttribute("href"),
    ).toBe("/dashboard/worktrees/worktree-1");
    expect(screen.getByText("xcodebuild failed")).toBeDefined();
    expect(
      screen.getByRole("heading", { name: "Needs attention" }),
    ).toBeDefined();
    expect(
      document.querySelector('[data-slot="action-center-items"]')?.className,
    ).toContain("repeat(auto-fit,minmax(min(100%,32rem),1fr))");
    expect(
      document.querySelector('[data-slot="action-center-items"]')?.className,
    ).toContain("items-stretch");

    const activeCard = screen
      .getByRole("link", { name: "Session #9" })
      .closest('[data-slot="card"]');
    expect(activeCard).not.toBeNull();
    expect(
      within(activeCard as HTMLElement).getByText("Active").className,
    ).toContain("bg-emerald-500/10");
    expect(within(activeCard as HTMLElement).getByText("Queued")).toBeDefined();
    expect(
      within(activeCard as HTMLElement).getByText("Waiting for worktree"),
    ).toBeDefined();

    const workflowCard = screen
      .getByRole("link", { name: "Deploy application #8" })
      .closest('[data-slot="card"]');
    expect(workflowCard).not.toBeNull();
    const workflowWorktreeLinks = within(
      workflowCard as HTMLElement,
    ).getAllByRole("link", { name: /feature-aide/ });
    expect(workflowWorktreeLinks).toHaveLength(2);
    expect(workflowWorktreeLinks[0]?.textContent).toBe("projects/feature-aide");
    expect(workflowWorktreeLinks[0]?.getAttribute("href")).toBe(
      "/dashboard/worktrees/worktree-1",
    );
    expect(workflowWorktreeLinks[1]?.textContent).toContain("feature/AIDE-101");
    expect(
      within(workflowCard as HTMLElement).queryByText("WORKTREE:worktree-1"),
    ).toBeNull();
    expect(workflowCard?.className).toContain("border-l-4");

    const failedCard = screen
      .getByRole("link", { name: "Debug" })
      .closest('[data-slot="card"]');
    expect(failedCard).not.toBeNull();
    expect(failedCard?.className).not.toContain("border-l-4");
    expect(failedCard?.className).not.toContain("border-l-transparent");
  });

  test("answers plan and workflow questions with their existing mutations", async () => {
    renderPage();
    const planLink = await screen.findByRole("link", { name: "Plan #4" });
    const planCard = planLink.closest('[data-slot="card"]');
    expect(planCard).not.toBeNull();
    fireEvent.click(within(planCard as HTMLElement).getByText("Recommended"));
    fireEvent.click(
      within(planCard as HTMLElement).getByRole("button", {
        name: "Submit answer",
      }),
    );

    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        expect.stringContaining("AnswerActionCenterRunQuestion"),
        {
          batchId: "batch-1",
          answers: { "question-1": { answers: ["Recommended"] } },
        },
      ),
    );

    const workflowLink = screen.getByRole("link", {
      name: "Deploy application #8",
    });
    const workflowCard = workflowLink.closest('[data-slot="card"]');
    fireEvent.click(within(workflowCard as HTMLElement).getByText("Confirm"));
    fireEvent.click(
      within(workflowCard as HTMLElement).getByRole("button", {
        name: "Submit answer",
      }),
    );
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        expect.stringContaining("AnswerActionCenterWorkflowQuestion"),
        {
          batchId: "workflow-batch-1",
          answers: { "workflow-question-1": { answers: ["Confirm"] } },
        },
      ),
    );
  });

  test("acknowledges a failed item without deleting it", async () => {
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Acknowledge" }));

    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        expect.stringContaining("AcknowledgeActionCenterItem"),
        {
          input: {
            resourceKind: "BUILD",
            resourceId: "build-failed",
            failureFingerprint: "BUILD:build-failed:0:2026-07-26T12:00:00.000Z",
          },
        },
      ),
    );
  });

  test("optimistically dismisses an unrun build", async () => {
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Dismiss" }));

    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        expect.stringContaining("DismissActionCenterItem"),
        {
          input: {
            resourceKind: "BUILD",
            resourceId: "build-unrun",
            dismissalFingerprint: "BUILD:build-unrun:UNRUN_BUILD",
          },
        },
      ),
    );
    expect(
      screen.queryByRole("link", { name: "Debug runnable build" }),
    ).toBeNull();
  });
});

describe("MiniActionCenter", () => {
  test("shows question previews and links without answer controls", async () => {
    render(
      <ActionCenterProvider>
        <MiniActionCenter />
      </ActionCenterProvider>,
    );

    expect(await screen.findByText("Approach")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Bulk Merge" })).toBeNull();
    expect(
      request.mock.calls.some(([query]) => query.includes("WorktreeMerge")),
    ).toBe(false);
    expect(screen.getByText("Queued · Waiting for worktree")).toBeDefined();
    expect(screen.queryByRole("radio", { name: "Recommended" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Submit answer" })).toBeNull();
    expect(
      screen.getByRole("link", { name: "Action Center" }).getAttribute("href"),
    ).toBe("/dashboard/action-center");
    const compactItem = document.querySelector(
      '[data-slot="action-center-compact-item"]',
    );
    expect(compactItem?.className).toContain("overflow-hidden");
    expect(compactItem?.className).toContain("space-y-1.5");
    expect(compactItem?.className).toContain("py-1.5");
    const worktreeLink = compactItem?.querySelector(
      'a[href="/dashboard/worktrees/worktree-1"]',
    );
    expect(worktreeLink?.className).toContain("overflow-hidden");
    expect(worktreeLink?.textContent).toBe("feature/AIDE-101");
    expect(worktreeLink?.querySelectorAll("span")).toHaveLength(1);
    expect(
      screen
        .getByRole("button", { name: "Acknowledge Debug" })
        .getAttribute("data-size"),
    ).toBe("icon-xs");
    expect(
      screen
        .getByRole("button", { name: "Dismiss Debug runnable build" })
        .getAttribute("data-size"),
    ).toBe("icon-xs");
    expect(
      screen.getByRole("button", { name: "Run" }).getAttribute("data-size"),
    ).toBe("xs");
  });

  test("shows initial query errors instead of the empty state", async () => {
    request.mockRejectedValueOnce(new Error("Action Center is unavailable"));

    render(
      <ActionCenterProvider>
        <MiniActionCenter />
      </ActionCenterProvider>,
    );

    expect(
      await screen.findByText("Action Center is unavailable"),
    ).toBeDefined();
    expect(screen.queryByText("Nothing needs action.")).toBeNull();
  });

  test("shows compact action failures", async () => {
    render(
      <ActionCenterProvider>
        <MiniActionCenter />
      </ActionCenterProvider>,
    );
    const acknowledge = await screen.findByRole("button", {
      name: "Acknowledge Debug",
    });
    request.mockRejectedValueOnce(new Error("Acknowledge failed"));

    fireEvent.click(acknowledge);

    expect(await screen.findByText("Acknowledge failed")).toBeDefined();
  });
});

describe("Action Center worktrees", () => {
  const worktree = {
    ...question.worktree,
    codebaseRepositoryId: "local-repo",
    headSha: "abc123",
  };
  const dirty = {
    ...active,
    key: "WORKTREE:worktree-1",
    resourceKind: "WORKTREE",
    reason: "DIRTY_WORKTREE",
    resourceId: worktree.id,
    href: "/dashboard/worktrees/worktree-1",
    displayNumber: null,
    label: "Example repository",
    summary: "Studio Mac",
    status: "DIRTY",
    phase: null,
    worktree,
  };
  const withoutRequest = {
    ...dirty,
    reason: "WORKTREE_WITHOUT_REQUEST",
    status: "NO_OPEN_REQUEST",
  };
  const dirtyCase = { card: dirty, badges: ["Dirty"] };
  const worktreeCases = [
    dirtyCase,
    { card: withoutRequest, badges: ["No open PR/MR"] },
    {
      card: { ...dirty, secondaryReason: withoutRequest.reason },
      badges: ["Dirty", "No open PR/MR"],
    },
  ];
  const badgeLabels = (card: Element) =>
    Array.from(
      card.querySelectorAll('[data-slot="badge"]'),
      (badge) => badge.textContent,
    );
  const dirtyPage = {
    ...page,
    items: [dirty],
    totalCount: 1,
    needsAttentionCount: 1,
    activeCount: 0,
  };
  const menuName = /Quick actions for Studio Mac · projects\/feature-aide/;
  const review = {
    id: "review-changes",
    name: "Check changes",
    quickActionIconKey: "search",
    hasPlainTrigger: true,
    triggerChoices: [],
  };
  const reviewRun = {
    id: "run-1",
    workflowId: review.id,
    displayNumber: 1,
    status: "RUNNING",
  };
  const manageReview = { name: `Manage running ${review.name}` };
  const summary = (
    activeRuns: (typeof reviewRun)[] = [],
    resourceId = worktree.id,
  ) => ({
    resourceKind: "WORKTREE",
    resourceId,
    activeRuns,
  });

  test("adds and removes dirty cards through the shared Action Center subscription", async () => {
    vi.useFakeTimers();
    try {
      const subscribe = vi.fn(
        (_operation: { query: string }, _sink: { next: () => void }) => vi.fn(),
      );
      subscriptions.mockReturnValue({ subscribe } as never);
      const cleanPage = {
        ...dirtyPage,
        items: [],
        totalCount: 0,
        needsAttentionCount: 0,
      };
      request.mockResolvedValue(both(cleanPage) as never);
      render(<MiniActionCenter />);
      await act(() => vi.advanceTimersByTimeAsync(0));
      const [operation, sink] = subscribe.mock.calls[0]!;
      expect(operation.query).toContain("actionCenterChanged");
      const notify = async () => {
        await act(async () => {
          sink.next();
          await vi.advanceTimersByTimeAsync(5_000);
        });
      };
      request.mockResolvedValue(both(dirtyPage) as never);
      await notify();
      expect(screen.getByText("Dirty")).toBeDefined();
      request.mockResolvedValue(both(cleanPage) as never);
      await notify();
      expect(screen.queryByText("Dirty")).toBeNull();
      expect(subscribe).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test.each([
    ...worktreeCases.map((example) => ({
      ...example,
      branch: worktree.branch,
      headSha: worktree.headSha,
      choice: null,
    })),
    { ...dirtyCase, branch: null, headSha: worktree.headSha, choice: "review" },
    { ...dirtyCase, branch: worktree.branch, headSha: null, choice: null },
  ])(
    "launches a standard workflow with the displayed checkout ($badges, $branch, $headSha)",
    async ({ card, badges, branch, headSha, choice }) => {
      const item = { ...card, worktree: { ...worktree, branch, headSha } };
      const workflow = {
        ...review,
        hasPlainTrigger: !choice,
        triggerChoices: choice ? [{ key: choice, label: "Review diff" }] : [],
      };
      let cleaned = false;
      request.mockImplementation(async (query) => {
        if (query.includes("query ActionCenter"))
          return both(
            cleaned
              ? {
                  ...dirtyPage,
                  items: [],
                  totalCount: 0,
                  needsAttentionCount: 0,
                }
              : { ...dirtyPage, items: [item] },
          ) as never;
        if (query.includes("workflowQuickActions"))
          return { workflowQuickActions: [workflow] } as never;
        if (query.includes("workflowTargetSummaries"))
          return { workflowTargetSummaries: [summary()] } as never;
        if (query.includes("triggerWorkflow")) {
          cleaned = true;
          return { triggerWorkflow: { id: "run-1" } } as never;
        }
        throw new Error(`Unexpected operation: ${query}`);
      });
      renderPage();

      const button = await screen.findByRole("button", { name: menuName });
      const attention = within(
        screen.getByRole("region", { name: "Needs attention" }),
      );
      const title = attention.getByRole("link", { name: dirty.label });
      expect(title.getAttribute("href")).toBe(dirty.href);
      const displayed = title.closest('[data-slot="card"]')!;
      expect(displayed.className).toContain("bg-blue-500/10");
      expect(badgeLabels(displayed)).toEqual(badges);
      expect(
        request.mock.calls.find(([query]) =>
          query.includes("query ActionCenter("),
        )?.[0],
      ).toContain("secondaryReason");
      expect(
        attention.getByText("Studio Mac · projects/feature-aide"),
      ).toBeDefined();
      expect(
        attention
          .getByRole("link", { name: branch ?? "Detached HEAD" })
          .getAttribute("href"),
      ).toBe(dirty.href);
      expect(request).toHaveBeenCalledWith(
        expect.stringContaining("workflowQuickActions"),
        {
          kind: "STANDARD",
          resourceKind: "WORKTREE",
          repositoryId: worktree.codebaseRepositoryId,
        },
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );

      fireEvent.keyDown(button, { key: "Enter" });
      fireEvent.click(
        await screen.findByRole("menuitem", { name: workflow.name }),
      );
      if (choice)
        fireEvent.click(
          await screen.findByRole("menuitem", { name: "Review diff" }),
        );
      expect(request).toHaveBeenCalledWith(
        expect.stringContaining("triggerWorkflow"),
        {
          input: {
            workflowId: workflow.id,
            resourceKind: "WORKTREE",
            resourceId: worktree.id,
            subjectKey: dirty.key,
            expectedWorktree: { branch, headSha },
            choice,
            sessionData: {},
          },
        },
      );
      await waitFor(() => expect(screen.queryByText(dirty.label)).toBeNull());
    },
  );

  test("refreshes the queue and retries failed run summaries for a listed worktree", async () => {
    let recovered = false;
    request.mockImplementation(async (query) => {
      if (query.includes("workflowQuickActions"))
        return { workflowQuickActions: [review] } as never;
      if (query.includes("workflowTargetSummaries")) {
        if (!recovered) throw new Error("Runs unavailable");
        return { workflowTargetSummaries: [summary([reviewRun])] } as never;
      }
      if (query.includes("refreshActionCenter"))
        return { refreshActionCenter: true } as never;
      return both(dirtyPage) as never;
    });
    renderPage();
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Runs unavailable",
    );
    expect(screen.queryByRole("button", manageReview)).toBeNull();

    recovered = true;
    request.mockClear();
    fireEvent.click(
      screen.getByRole("button", { name: "Refresh Action Center" }),
    );

    expect(await screen.findByRole("button", manageReview)).toBeDefined();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(request).toHaveBeenCalledWith(
      expect.stringContaining("query ActionCenter("),
      expect.anything(),
      expect.anything(),
    );
  });

  test("shows a dirty worktree's run after launch and clears it on completion", async () => {
    const subscribe = vi.fn(
      (
        _operation: { query: string },
        _sink: { next: (value: unknown) => void },
      ) => vi.fn(),
    );
    subscriptions.mockReturnValue({ subscribe } as never);
    let runs: (typeof reviewRun)[] = [];
    request.mockImplementation(async (query) => {
      if (query.includes("workflowQuickActions"))
        return { workflowQuickActions: [review] } as never;
      if (query.includes("workflowTargetSummaries"))
        return { workflowTargetSummaries: [summary(runs)] } as never;
      if (query.includes("triggerWorkflow")) {
        runs = [reviewRun];
        return { triggerWorkflow: reviewRun } as never;
      }
      return both(dirtyPage) as never;
    });
    renderPage();
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        expect.stringContaining("workflowTargetSummaries"),
        { targets: [{ resourceKind: "WORKTREE", resourceId: worktree.id }] },
        expect.anything(),
      ),
    );
    expect(screen.queryByRole("button", manageReview)).toBeNull();
    fireEvent.keyDown(screen.getByRole("button", { name: menuName }), {
      key: "Enter",
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: review.name }));
    const badge = await screen.findByRole("button", manageReview);
    expect(badgeLabels(screen.getByText("Dirty").parentElement!)).toEqual([
      "Dirty",
      review.name,
    ]);
    expect(badge.querySelector('[data-slot="spinner"]')).not.toBeNull();

    runs = [];
    const [, sink] = subscribe.mock.calls.find(([{ query }]) =>
      query.includes("WorkflowTargetRuns"),
    )!;
    await act(async () =>
      sink.next({ data: { workflowChanges: { definitionsChanged: false } } }),
    );
    await waitFor(() =>
      expect(screen.queryByRole("button", manageReview)).toBeNull(),
    );
    expect(screen.getByText("Dirty")).toBeDefined();
    expect(screen.getByRole("button", { name: menuName })).toBeDefined();
  });

  test("groups eligible runs once on a combined card and manages the selected run", async () => {
    const publish = {
      ...review,
      id: "publish",
      name: "Publish",
      hasPlainTrigger: false,
      triggerChoices: [{ key: "draft", label: "Draft" }],
    };
    const ineligible = {
      ...review,
      id: "disabled",
      name: "Disabled",
      hasPlainTrigger: false,
    };
    const card = { ...dirty, secondaryReason: withoutRequest.reason };
    let runs = [
      reviewRun,
      { ...reviewRun, id: "run-2", displayNumber: 2, status: "QUEUED" },
      { ...reviewRun, id: "run-3", displayNumber: 3, workflowId: publish.id },
      {
        ...reviewRun,
        id: "run-4",
        displayNumber: 4,
        workflowId: ineligible.id,
      },
      { ...reviewRun, id: "run-5", displayNumber: 5, workflowId: "unrelated" },
    ];
    request.mockImplementation(async (query, variables) => {
      if (query.includes("workflowQuickActions"))
        return { workflowQuickActions: [review, publish, ineligible] } as never;
      if (query.includes("workflowTargetSummaries"))
        return { workflowTargetSummaries: [summary(runs)] } as never;
      if (query.includes("cancelWorkflowRun")) {
        runs = runs.filter(({ id }) => id !== variables?.id);
        return {
          cancelWorkflowRun: { id: variables?.id, status: "CANCELLED" },
        } as never;
      }
      return both({ ...dirtyPage, items: [card] }) as never;
    });
    render(
      <ActionCenterProvider>
        <ActionCenterPage />
        <MiniActionCenter />
      </ActionCenterProvider>,
    );
    const badge = await screen.findByRole("button", manageReview);
    expect(badge.textContent).toContain(review.name);
    expect(badge.textContent).toContain("2");
    expect(
      screen.getByRole("button", { name: "Manage running Publish" }),
    ).toBeDefined();
    expect(
      screen.getAllByRole("button", { name: /Manage running/ }),
    ).toHaveLength(2);
    const sidebar = within(
      screen.getByRole("region", { name: "Mini Action Center" }),
    );
    expect(sidebar.getByText("No open PR/MR")).toBeDefined();
    expect(
      sidebar.queryByRole("button", { name: /Manage running/ }),
    ).toBeNull();

    fireEvent.keyDown(badge, { key: "Enter" });
    expect(await screen.findByText("Workflow run #1")).toBeDefined();
    expect(screen.getByText("Workflow run #2")).toBeDefined();
    expect(screen.getAllByRole("menuitem", { name: "Pause" })).toHaveLength(1);
    expect(
      screen
        .getAllByRole("menuitem", { name: "View" })
        .map((link) => link.getAttribute("href")),
    ).toEqual([
      "/dashboard/workflows/runs/run-1",
      "/dashboard/workflows/runs/run-2",
    ]);
    fireEvent.click(
      screen.getAllByRole("menuitem", { name: "Cancel run" })[1]!,
    );
    expect(request).toHaveBeenCalledWith(
      expect.stringContaining("cancelWorkflowRun"),
      { id: "run-2" },
    );
    await waitFor(() =>
      expect(screen.getByRole("button", manageReview).textContent).toBe(
        review.name,
      ),
    );
  });

  test("distinguishes matching checkouts on different agents in cards and quick actions", async () => {
    const second = {
      ...dirty,
      key: "WORKTREE:worktree-2",
      resourceId: "worktree-2",
      href: "/dashboard/worktrees/worktree-2",
      summary: "Build Mac",
      worktree: { ...worktree, id: "worktree-2" },
    };
    request.mockImplementation(async (query) => {
      if (query.includes("workflowQuickActions"))
        return { workflowQuickActions: [review] } as never;
      if (query.includes("workflowTargetSummaries"))
        return {
          workflowTargetSummaries: [
            summary([reviewRun]),
            summary([], second.resourceId),
          ],
        } as never;
      return both({
        ...dirtyPage,
        items: [withoutRequest, second],
        totalCount: 2,
        needsAttentionCount: 2,
      }) as never;
    });
    renderPage();
    const badge = await screen.findByRole("button", manageReview);
    expect(
      request.mock.calls.filter(([query]) =>
        query.includes("workflowQuickActions"),
      ),
    ).toHaveLength(1);
    for (const item of [withoutRequest, second]) {
      const location = `${item.summary} · ${worktree.relativePath}`;
      const button = await screen.findByRole("button", {
        name: `Quick actions for ${location} · ${worktree.branch}`,
      });
      const card = within(button.closest<HTMLElement>('[data-slot="card"]')!);
      expect(card.queryByRole("button", manageReview)).toBe(
        item === withoutRequest ? badge : null,
      );
      expect(card.getByText(location)).toBeDefined();
      expect(
        card.getByRole("link", { name: item.label }).getAttribute("href"),
      ).toBe(item.href);
    }
  });

  test("keeps the worktree link without an empty quick action menu", async () => {
    request.mockImplementation(
      async (query) =>
        (query.includes("workflowQuickActions")
          ? { workflowQuickActions: [] }
          : both(dirtyPage)) as never,
    );
    renderPage();
    expect(
      await screen.findByRole("link", { name: dirty.label }),
    ).toBeDefined();
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        expect.stringContaining("workflowQuickActions"),
        expect.anything(),
        expect.anything(),
      ),
    );
    expect(screen.queryByRole("button", { name: menuName })).toBeNull();
    expect(
      request.mock.calls.some(([query]) =>
        query.includes("workflowTargetSummaries"),
      ),
    ).toBe(false);
  });

  test.each(worktreeCases)(
    "shows compact worktree badges without quick actions ($badges)",
    async ({ card, badges }) => {
      request.mockResolvedValue(both({ ...dirtyPage, items: [card] }) as never);
      render(<MiniActionCenter />);
      const title = await screen.findByRole("link", { name: card.label });
      expect(title.getAttribute("href")).toBe(card.href);
      const displayed = title.closest(
        '[data-slot="action-center-compact-item"]',
      )!;
      expect(badgeLabels(displayed)).toEqual(badges);
      expect(
        screen.getByText("Studio Mac · projects/feature-aide"),
      ).toBeDefined();
      expect(screen.getByText(worktree.branch)).toBeDefined();
      expect(screen.queryByRole("button", { name: menuName })).toBeNull();
      expect(
        request.mock.calls.some(([query]) =>
          /workflowQuickActions|workflowTargetSummaries/.test(query),
        ),
      ).toBe(false);
    },
  );
});

describe("Action Center requests", () => {
  const pr = {
    ...active,
    key: "PULL_REQUEST:pr",
    resourceKind: "PULL_REQUEST",
    reason: "READY_TO_MERGE",
    href: "/github/pull-requests/acme/app/42",
    label: "Ship search",
    request: {
      provider: "GITHUB",
      repositoryId: "repo",
      repositoryName: "acme/app",
      number: 42,
      branch: "feature",
      headSha: "sha",
      url: "https://github.com/acme/app/pull/42",
      draft: false,
      pipelineStatus: "SUCCESS",
      pipelineUrl: "https://github.com/acme/app/actions",
      approvalStatus: "APPROVED",
      isMine: true,
      requiresMyApproval: false,
      canMerge: true,
      mergeBlockedReason: null,
    },
  };
  test("shows pipeline and approval and offers Merge only for confirmed readiness", async () => {
    request.mockResolvedValue(both({ ...page, items: [pr] }) as never);
    renderPage();
    expect(
      await screen.findByRole("link", { name: "#42 Ship search" }),
    ).toBeDefined();
    expect(screen.getByText("Approved")).toBeDefined();
    expect(
      screen.getByRole("link", { name: "Success" }).getAttribute("href"),
    ).toContain("/actions");
    expect(screen.getByRole("button", { name: "Merge" })).toBeDefined();
  });
  test.each([true, false])(
    "removes merge readiness on both surfaces when a new head is pending (hide running in sidebar: %s)",
    async (hideRunning) => {
      const subscribe = vi.fn(
        (_operation: { query: string }, _sink: { next: () => void }) => vi.fn(),
      );
      subscriptions.mockReturnValue({ subscribe } as never);
      const readyRequest = { ...pr.request, approvalStatus: "NONE" };
      const ready = {
        items: [{ ...pr, request: readyRequest }],
        nextCursor: null,
        totalCount: 1,
        needsAttentionCount: 1,
        activeCount: 0,
      };
      request.mockResolvedValue(both(ready) as never);
      render(
        <ActionCenterProvider>
          <ActionCenterPage />
          <MiniActionCenter />
        </ActionCenterProvider>,
      );
      expect(await screen.findAllByText("Ready to merge")).toHaveLength(2);
      expect(screen.getAllByText("Success")).toHaveLength(2);
      expect(screen.getAllByRole("button", { name: "Merge" })).toHaveLength(2);

      const pending = {
        ...ready,
        items: [
          {
            ...pr,
            reason: "ACTIVE",
            request: {
              ...readyRequest,
              headSha: "new-head",
              pipelineStatus: "PENDING",
              canMerge: false,
            },
          },
        ],
        needsAttentionCount: 0,
        activeCount: 1,
      };
      request.mockResolvedValue({
        full: pending,
        sidebar: hideRunning
          ? { ...pending, items: [], totalCount: 0, activeCount: 0 }
          : pending,
      } as never);
      const [, sink] = subscribe.mock.calls[0]!;
      await act(async () => sink.next());

      const activeSection = within(
        screen.getByRole("region", { name: "Active" }),
      );
      const attention = within(
        screen.getByRole("region", { name: "Needs attention" }),
      );
      expect(activeSection.getByText("Pending")).toBeDefined();
      expect(activeSection.getByText("1")).toBeDefined();
      expect(attention.getByText("0")).toBeDefined();
      const sidebar = within(
        screen.getByRole("region", { name: "Mini Action Center" }),
      );
      expect(sidebar.getByText(hideRunning ? "0" : "1")).toBeDefined();
      expect(
        sidebar.getByText(hideRunning ? "Nothing needs action." : "Pending"),
      ).toBeDefined();
      expect(screen.queryByText("Success")).toBeNull();
      expect(screen.queryByText("Ready to merge")).toBeNull();
      expect(screen.queryByRole("button", { name: "Merge" })).toBeNull();
    },
  );
  test.each([
    ["GITHUB", "PULL_REQUEST", "NONE"],
    ["GITLAB", "MERGE_REQUEST", "NOT_REQUIRED"],
  ] as const)(
    "shows a neutral no-decision badge and Merge under Needs attention for %s",
    async (provider, resourceKind, approvalStatus) => {
      request.mockResolvedValue(
        both({
          ...page,
          items: [
            {
              ...pr,
              resourceKind,
              request: { ...pr.request, provider, approvalStatus },
            },
          ],
        }) as never,
      );
      renderPage();
      const attention = within(
        await screen.findByRole("region", { name: "Needs attention" }),
      );
      expect(attention.getByText("No decision").className).not.toContain(
        "amber",
      );
      expect(attention.getByRole("button", { name: "Merge" })).toBeDefined();
    },
  );
  test("shows failed request CI under Needs attention and colors missing required approval amber", async () => {
    request.mockResolvedValue(
      both({
        ...page,
        items: [
          {
            ...pr,
            reason: "FAILED",
            request: {
              ...pr.request,
              pipelineStatus: "FAILURE",
              approvalStatus: "REVIEW_REQUIRED",
              canMerge: false,
            },
          },
        ],
      }) as never,
    );
    renderPage();
    const attention = within(
      await screen.findByRole("region", { name: "Needs attention" }),
    );
    expect(attention.getByRole("link", { name: "Failure" })).toBeDefined();
    expect(attention.getByText("Not approved").className).toContain("amber");
    expect(attention.queryByRole("button", { name: "Merge" })).toBeNull();
  });

  const failedRequest = {
    ...pr,
    reason: "FAILED",
    worktree: { ...pr.worktree, branch: pr.request.branch },
    request: {
      ...pr.request,
      canMerge: false,
      pipelineStatus: "FAILURE",
      codebaseRepositoryId: "local-repo",
    },
  };
  const diagnose = {
    id: "diagnose",
    name: "Diagnose CI",
    quickActionIconKey: "search",
    hasPlainTrigger: true,
    triggerChoices: [],
  };
  const menuName = /Failed pipeline quick actions for/;

  test.each(["GITHUB", "GITLAB"])(
    "starts a configured worktree workflow from a failed %s request and removes the menu when CI recovers",
    async (provider) => {
      const github = provider === "GITHUB";
      const pipeline = {
        provider,
        id: "27",
        headSha: "sha",
        url: null,
        status: github ? "TIMED_OUT" : "FAILED",
        ...(github
          ? { repositoryGithubId: "repo", workflowRunId: "123" }
          : { projectId: "repo" }),
      };
      const item = {
        ...failedRequest,
        resourceKind: github ? "PULL_REQUEST" : "MERGE_REQUEST",
        request: {
          ...failedRequest.request,
          provider,
          pipelineStatus: github ? "FAILURE" : "FAILED",
          failingPipelines: [
            {
              repositoryGithubId: null,
              projectId: null,
              workflowRunId: null,
              ...pipeline,
            },
          ],
        },
      };
      const started = Promise.withResolvers<void>();
      const recovered = {
        ...item,
        reason: "ACTIVE",
        request: {
          ...item.request,
          pipelineStatus: "SUCCESS",
          codebaseRepositoryId: null,
          failingPipelines: [],
        },
      };
      let current: typeof item | typeof recovered = item;
      request.mockImplementation(async (query) => {
        if (query.includes("query ActionCenter")) {
          return both({ ...page, items: [current] }) as never;
        }
        if (query.includes("workflowQuickActions")) {
          const workflow = github
            ? diagnose
            : {
                ...diagnose,
                hasPlainTrigger: false,
                triggerChoices: [{ key: "logs", label: "Inspect logs" }],
              };
          return { workflowQuickActions: [workflow] } as never;
        }
        if (query.includes("triggerWorkflow")) {
          await started.promise;
          current = recovered;
          return { triggerWorkflow: { id: "run-1" } } as never;
        }
        throw new Error(`Unexpected operation: ${query}`);
      });
      if (github) renderPage();
      else render(<MiniActionCenter />);

      const button = await screen.findByRole("button", { name: menuName });
      expect(button.getAttribute("aria-label")).toContain(
        github ? "#42" : "!42",
      );
      expect(button.getAttribute("data-size")).toBe(
        github ? "icon-sm" : "icon-xs",
      );
      expect(request).toHaveBeenCalledWith(
        expect.stringContaining("workflowQuickActions"),
        {
          kind: "FAILING_PIPELINE",
          resourceKind: "WORKTREE",
          repositoryId: "local-repo",
        },
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      fireEvent.keyDown(button, { key: "Enter" });
      const action = await screen.findByRole("menuitem", {
        name: diagnose.name,
      });
      expect(screen.getAllByRole("menuitem")).toHaveLength(1);
      expect(
        request.mock.calls.some(([query]) => query.includes("triggerWorkflow")),
      ).toBe(false);
      fireEvent.click(action);
      if (!github) {
        fireEvent.click(
          await screen.findByRole("menuitem", { name: "Inspect logs" }),
        );
      }
      expect(button.getAttribute("aria-busy")).toBe("true");
      fireEvent.keyDown(button, { key: "Enter" });
      expect(
        (
          await screen.findByRole("menuitem", { name: /Diagnose CI/ })
        ).getAttribute("aria-disabled"),
      ).toBe("true");
      fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
      expect(request).toHaveBeenCalledWith(
        expect.stringContaining("triggerWorkflow"),
        {
          input: {
            workflowId: diagnose.id,
            resourceKind: "WORKTREE",
            resourceId: "worktree-1",
            expectedWorktree: { branch: "feature", headSha: "sha" },
            subjectKey: "WORKTREE:worktree-1",
            choice: github ? null : "logs",
            sessionData: { worktree: { failingPipelines: [pipeline] } },
          },
        },
      );
      started.resolve();
      await screen.findByRole("link", { name: "Success" });
      expect(screen.queryByRole("button", { name: menuName })).toBeNull();
    },
  );

  test("keeps the failure link without an empty quick actions menu", async () => {
    request.mockImplementation(async (query) => {
      if (query.includes("workflowQuickActions"))
        return { workflowQuickActions: [] } as never;
      return both({
        ...page,
        items: [
          failedRequest,
          { ...failedRequest, key: "unlinked", worktree: null },
          {
            ...failedRequest,
            key: "stale",
            request: { ...failedRequest.request, codebaseRepositoryId: null },
          },
        ],
      }) as never;
    });
    renderPage();
    expect(
      await screen.findAllByRole("link", { name: "Failure" }),
    ).toHaveLength(3);
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        expect.stringContaining("workflowQuickActions"),
        expect.objectContaining({ repositoryId: "local-repo" }),
        expect.anything(),
      ),
    );
    expect(screen.queryByRole("button", { name: menuName })).toBeNull();
  });

  test("reports a quick action launch error and allows another attempt", async () => {
    request.mockImplementation(async (query) => {
      if (query.includes("workflowQuickActions"))
        return { workflowQuickActions: [diagnose] } as never;
      if (query.includes("triggerWorkflow"))
        throw new Error("Workflow failed to start");
      return both({ ...page, items: [failedRequest] }) as never;
    });
    renderPage();
    const button = await screen.findByRole("button", { name: menuName });
    fireEvent.keyDown(button, { key: "Enter" });
    fireEvent.click(
      await screen.findByRole("menuitem", { name: diagnose.name }),
    );
    expect(await screen.findByText("Workflow failed to start")).toBeDefined();
    expect(request).toHaveBeenCalledWith(
      expect.stringContaining("triggerWorkflow"),
      {
        input: expect.objectContaining({
          expectedWorktree: { branch: "feature", headSha: "sha" },
          sessionData: { worktree: { failingPipelines: [] } },
        }),
      },
    );
    expect(button.getAttribute("aria-busy")).toBe("false");
  });

  test("does not offer a green merge action for blocked or draft requests", async () => {
    request.mockResolvedValue(
      both({
        ...page,
        items: [{ ...pr, request: { ...pr.request, canMerge: false } }],
      }) as never,
    );
    renderPage();
    await screen.findByRole("link", { name: "#42 Ship search" });
    expect(screen.queryByRole("button", { name: "Merge" })).toBeNull();
  });
  test("reads the sidebar list and only the full totals in one request", async () => {
    render(<MiniActionCenter />);
    await screen.findByRole("link", { name: "Plan #4" });
    const reads = request.mock.calls.filter(([query]) =>
      String(query).includes("query ActionCenter"),
    );
    expect(reads).toHaveLength(1);
    expect(String(reads[0]![0])).toContain("surface: SIDEBAR");
    expect(String(reads[0]![0])).toContain("surface: FULL");
    expect(reads[0]![1]).toEqual({ sidebarFirst: 50, fullFirst: 1 });
  });

  test("lists the full surface only while the page displays it", async () => {
    const view = render(
      <ActionCenterProvider>
        <ActionCenterPage />
        <MiniActionCenter />
      </ActionCenterProvider>,
    );
    await screen.findAllByRole("link", { name: "Plan #4" });
    const reads = () =>
      request.mock.calls.filter(([query]) =>
        String(query).includes("query ActionCenter("),
      );
    expect(reads()).toHaveLength(1);
    expect(reads()[0]![1]).toEqual({ sidebarFirst: 50, fullFirst: 50 });

    view.rerender(
      <ActionCenterProvider>
        <MiniActionCenter />
      </ActionCenterProvider>,
    );
    // Leaving the page stops listing it; the shell keeps only its totals.
    await waitFor(() =>
      expect(reads().at(-1)![1]).toEqual({ sidebarFirst: 50, fullFirst: 1 }),
    );
  });
});
