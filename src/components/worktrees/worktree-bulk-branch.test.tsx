import {
  WORKTREE_BRANCH_EXPECTED_SOURCE_CAPABILITY,
  WORKTREE_BRANCH_JOB_KIND,
  WORKTREE_PREPARATION_JOB_KIND,
} from "@ai-development-environment/agent-contract/worktrees";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { controlPlaneRequest } from "@/lib/control-plane-client";

import type { Worktree, WorktreeAgentGroup } from "./types";
import { WorktreeBulkBranch } from "./worktree-bulk-branch";

vi.mock("@/lib/control-plane-client", () => ({
  controlPlaneRequest: vi.fn(),
  onControlPlaneRecovery: vi.fn(() => vi.fn()),
}));

const request = vi.mocked(controlPlaneRequest);

class ResizeObserverMock {
  observe() {}
  unobserve() {}
  disconnect() {}
}

function worktree(id: string, changes: Partial<Worktree> = {}) {
  return {
    id,
    branch: `feature/${id}`,
    folder: `/repos/${id}`,
    relativePath: id,
    baseBranch: "develop",
    availability: "AVAILABLE",
    missingAt: null,
    ...changes,
  } as Worktree;
}

function agent(
  name: string,
  worktrees: Worktree[],
  remoteBranches = ["main", "develop", "release"],
): WorktreeAgentGroup {
  return {
    agent: {
      id: name,
      name,
      connectionStatus: "ONLINE",
      capabilities: [
        WORKTREE_BRANCH_JOB_KIND,
        WORKTREE_BRANCH_EXPECTED_SOURCE_CAPABILITY,
      ],
    },
    codebases: [
      {
        codebase: {
          id: `checkout-${name}`,
          folder: `/repo/${name}`,
          availability: "AVAILABLE",
          defaultBranch: "main",
          localBranches: worktrees.flatMap(({ branch }) => branch ?? []),
          remoteBranches,
        },
        repository: { id: "repo-1", name: "App" },
        worktrees,
      },
    ],
  } as WorktreeAgentGroup;
}

function completedBatch() {
  return {
    id: "batch-1",
    appId: "app-1",
    agentId: null,
    mode: "EXISTING",
    branchName: "release",
    ticketKey: null,
    status: "COMPLETED",
    createdAt: "2026-11-12T12:00:00.000Z",
    updatedAt: "2026-11-12T12:00:01.000Z",
    finishedAt: "2026-11-12T12:00:01.000Z",
    items: [
      {
        id: "item-1",
        worktreeId: "one",
        codebaseId: "checkout-Studio",
        repositoryName: "App",
        agentName: "Studio",
        folder: "/repos/one",
        sourceBranch: "feature/one",
        baseBranch: "develop",
        status: "SUCCEEDED",
        error: null,
        warning: null,
        jobId: "job-1",
      },
      {
        id: "item-2",
        worktreeId: "two",
        codebaseId: "checkout-Mini",
        repositoryName: "App",
        agentName: "Mini",
        folder: "/repos/two",
        sourceBranch: "feature/two",
        baseBranch: "main",
        status: "FAILED",
        error: "Git could not carry over local changes",
        warning: null,
        jobId: "job-2",
      },
    ],
  };
}

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", ResizeObserverMock);
  Element.prototype.scrollIntoView = vi.fn();
  request.mockImplementation(async (query) => {
    if (query.includes("mutation StartWorktreeBranchBatch"))
      return { startWorktreeBranchBatch: completedBatch() } as never;
    return { worktreeBranchBatches: [] } as never;
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  request.mockReset();
  document.cookie = "worktree-branch-mode=; Max-Age=0; Path=/";
});

async function choose(ariaLabel: string, option: string | RegExp) {
  const trigger = screen.getByRole("combobox", { name: ariaLabel });
  fireEvent.click(trigger);
  fireEvent.click(await screen.findByRole("option", { name: option }));
  // Radix restores focus asynchronously, which can dismiss the next dropdown.
  await waitFor(() => expect(document.activeElement).toBe(trigger));
}

test("submits the chosen visible worktrees with their own bases and shows mixed outcomes", async () => {
  const first = worktree("one", { hasStagedChanges: true });
  const extra = worktree("extra");
  const second = worktree("two");
  const agents = [
    agent("Studio", [first, extra], ["main", "develop", "release", "busy"]),
    agent("Mini", [second], ["main", "release"]),
  ];
  const allAgents = [
    agent("Studio", [first, extra, worktree("hidden", { branch: "busy" })]),
    agents[1]!,
  ];
  const onReload = vi.fn().mockResolvedValue(undefined);
  render(
    <WorktreeBulkBranch
      agents={agents}
      allAgents={allAgents}
      agentId={null}
      appId="app-1"
      disabled={false}
      onReload={onReload}
    />,
  );

  fireEvent.click(screen.getByRole("button", { name: "Bulk Change Branch" }));
  fireEvent.click(screen.getByRole("tab", { name: "Existing branch" }));
  await choose("Existing branch", /^busy,/);
  expect(
    screen
      .getByRole("checkbox", { name: "Select feature/one" })
      .hasAttribute("disabled"),
  ).toBe(true);
  expect(screen.queryByRole("checkbox", { name: "Select busy" })).toBeNull();
  expect(
    screen.getAllByText(
      "Another worktree in this clone already uses the destination branch.",
    ),
  ).toHaveLength(2);

  await choose("Existing branch", /^release,/);
  const firstChoice = screen.getByRole("checkbox", {
    name: "Select feature/one",
  });
  const firstFolder = screen.getByText("/repos/one");
  expect(firstChoice.getAttribute("aria-checked")).toBe("false");
  fireEvent.click(firstFolder);
  expect(firstChoice.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(firstFolder);
  expect(firstChoice.getAttribute("aria-checked")).toBe("false");
  fireEvent.click(firstChoice);
  const extraChoice = screen.getByRole("checkbox", {
    name: "Select feature/extra",
  });
  expect(extraChoice.hasAttribute("disabled")).toBe(true);
  fireEvent.click(screen.getByText("/repos/extra"));
  expect(extraChoice.getAttribute("aria-checked")).toBe("false");
  fireEvent.click(screen.getByRole("checkbox", { name: "Select feature/two" }));
  fireEvent.click(
    screen.getByRole("button", { name: "Change branch on 2 worktrees" }),
  );

  expect(request).toHaveBeenCalledWith(
    expect.stringContaining("mutation StartWorktreeBranchBatch"),
    {
      input: {
        appId: "app-1",
        agentId: null,
        requestId: expect.any(String),
        mode: "EXISTING",
        branchName: "release",
        ticketKey: null,
        items: [
          {
            worktreeId: "one",
            expectedBranch: "feature/one",
            baseBranch: "develop",
          },
          {
            worktreeId: "two",
            expectedBranch: "feature/two",
            baseBranch: "main",
          },
        ],
      },
    },
  );
  await screen.findByRole("heading", { name: "Bulk Change Branch completed" });
  expect(screen.getByText("Branch changed")).toBeDefined();
  expect(
    screen.getByText("Git could not carry over local changes"),
  ).toBeDefined();
  expect(onReload).toHaveBeenCalledOnce();
});

test("replaces a temporarily blocked selection with another worktree in its clone", async () => {
  const first = worktree("one");
  const second = worktree("two");
  const onReload = vi.fn().mockResolvedValue(undefined);
  const picker = (worktrees: Worktree[]) => {
    const agents = [agent("Studio", worktrees)];
    return (
      <WorktreeBulkBranch
        agents={agents}
        allAgents={agents}
        agentId={null}
        disabled={false}
        onReload={onReload}
      />
    );
  };
  const { rerender } = render(picker([first, second]));

  fireEvent.click(screen.getByRole("button", { name: "Bulk Change Branch" }));
  fireEvent.click(screen.getByRole("tab", { name: "Existing branch" }));
  await choose("Existing branch", /^release,/);

  const firstChoice = screen.getByRole("checkbox", {
    name: "Select feature/one",
  });
  const secondChoice = screen.getByRole("checkbox", {
    name: "Select feature/two",
  });
  fireEvent.click(firstChoice);
  expect(secondChoice.hasAttribute("disabled")).toBe(true);

  rerender(picker([{ ...first, hasConflicts: true }, second]));
  expect(secondChoice.hasAttribute("disabled")).toBe(false);
  fireEvent.click(secondChoice);

  rerender(picker([first, second]));
  expect(firstChoice.getAttribute("aria-checked")).toBe("false");
  expect(secondChoice.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(
    screen.getByRole("button", { name: "Change branch on 1 worktree" }),
  );
  expect(request).toHaveBeenCalledWith(
    expect.stringContaining("mutation StartWorktreeBranchBatch"),
    {
      input: expect.objectContaining({
        items: [
          {
            worktreeId: "two",
            expectedBranch: "feature/two",
            baseBranch: "develop",
          },
        ],
      }),
    },
  );
  await screen.findByRole("heading", { name: "Bulk Change Branch completed" });
});

test("requires source checking and preparation support when applicable", async () => {
  const unguarded = agent("Legacy", [worktree("unguarded")]);
  unguarded.agent.capabilities = [WORKTREE_BRANCH_JOB_KIND];
  const unprepared = agent("Mini", [worktree("unprepared")]);
  unprepared.codebases[0]!.hasPreparations = true;
  const prepared = agent("Studio", [worktree("prepared")]);
  prepared.codebases[0]!.hasPreparations = true;
  prepared.agent.capabilities.push(WORKTREE_PREPARATION_JOB_KIND);
  const agents = [unguarded, unprepared, prepared];

  render(
    <WorktreeBulkBranch
      agents={agents}
      allAgents={agents}
      agentId={null}
      disabled={false}
      onReload={vi.fn().mockResolvedValue(undefined)}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Bulk Change Branch" }));
  fireEvent.click(screen.getByRole("tab", { name: "Existing branch" }));
  await choose("Existing branch", /^release,/);

  for (const branch of ["unguarded", "unprepared"]) {
    expect(
      screen
        .getByRole("checkbox", { name: `Select feature/${branch}` })
        .hasAttribute("disabled"),
    ).toBe(true);
  }
  expect(
    screen
      .getByRole("checkbox", { name: "Select feature/prepared" })
      .hasAttribute("disabled"),
  ).toBe(false);
  expect(
    screen.getAllByText("Update the agent to enable branch changes."),
  ).toHaveLength(2);
});

test("uses the selected Jira checkout to resolve one destination and applies a shared base", async () => {
  const agents = [
    agent("Studio", [worktree("one")]),
    agent("Mini", [worktree("two")]),
  ];
  request.mockImplementation(async (query) => {
    if (query.includes("query WorktreeTicketBranchContext"))
      return {
        worktreeTicketBranchContext: {
          ticketKey: "APP-42",
          ticketTitle: "Improve search",
          projectKey: "APP",
          branchNamingMode: "JAVASCRIPT",
          branchName: "feature/APP-42-search",
        },
      } as never;
    if (query.includes("mutation StartWorktreeBranchBatch"))
      return { startWorktreeBranchBatch: completedBatch() } as never;
    return { worktreeBranchBatches: [] } as never;
  });
  render(
    <WorktreeBulkBranch
      agents={agents}
      allAgents={agents}
      agentId={null}
      disabled={false}
      onReload={vi.fn().mockResolvedValue(undefined)}
    />,
  );

  fireEvent.click(screen.getByRole("button", { name: "Bulk Change Branch" }));
  fireEvent.click(screen.getByRole("tab", { name: "From ticket" }));
  await choose("Naming checkout", /^App · Mini,/);
  await choose("Base branch (optional)", "main");
  fireEvent.change(screen.getByLabelText("Ticket key"), {
    target: { value: "app-42" },
  });
  fireEvent.click(
    await screen.findByRole("checkbox", { name: "Select feature/one" }),
  );
  fireEvent.click(screen.getByRole("checkbox", { name: "Select feature/two" }));
  fireEvent.click(
    screen.getByRole("button", { name: "Change branch on 2 worktrees" }),
  );

  expect(request).toHaveBeenCalledWith(
    expect.stringContaining("query WorktreeTicketBranchContext"),
    {
      input: {
        codebaseId: "checkout-Mini",
        worktreeId: "two",
        ticketKey: "APP-42",
      },
    },
  );
  expect(request).toHaveBeenCalledWith(
    expect.stringContaining("mutation StartWorktreeBranchBatch"),
    {
      input: expect.objectContaining({
        mode: "TICKET",
        branchName: "feature/APP-42-search",
        ticketKey: "APP-42",
        items: [
          {
            worktreeId: "one",
            expectedBranch: "feature/one",
            baseBranch: "main",
          },
          {
            worktreeId: "two",
            expectedBranch: "feature/two",
            baseBranch: "main",
          },
        ],
      }),
    },
  );
  await screen.findByRole("heading", { name: "Bulk Change Branch completed" });
});

test("recovers active and latest completed results independently of visible worktrees", async () => {
  const completed = completedBatch();
  request.mockResolvedValue({
    worktreeBranchBatches: [
      {
        ...completed,
        id: "batch-active",
        status: "ACTIVE",
        branchName: "next",
      },
      completed,
      {
        ...completed,
        id: "batch-old",
        branchName: "old",
        createdAt: "2026-11-12T12:00:00.500Z",
        finishedAt: "2026-11-12T12:00:00.900Z",
      },
    ],
  } as never);
  render(
    <WorktreeBulkBranch
      agents={[]}
      allAgents={[]}
      agentId="Studio"
      appId="app-1"
      disabled={false}
      onReload={vi.fn().mockResolvedValue(undefined)}
    />,
  );

  fireEvent.click(screen.getByRole("button", { name: "Bulk Change Branch" }));
  await screen.findByRole("heading", { name: "Bulk Change Branch running" });
  expect(
    screen.getByRole("heading", { name: "Bulk Change Branch completed" }),
  ).toBeDefined();
  expect(screen.queryByText("old")).toBeNull();
  expect(screen.getByText("No worktrees match this view.")).toBeDefined();
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      expect.stringContaining("query WorktreeBranchBatches"),
      { appId: "app-1", agentId: "Studio" },
      { signal: expect.anything() },
    ),
  );
});
