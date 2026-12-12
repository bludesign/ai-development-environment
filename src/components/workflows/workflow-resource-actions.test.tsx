import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  controlPlaneRequest,
  controlPlaneSubscriptions,
} from "@/lib/control-plane-client";

import {
  WorkflowResourceMenuItems,
  type WorkflowMenuResource,
} from "./workflow-resource-actions";
import {
  useWorkflowQuickActions,
  WorkflowQuickActionMenuItems,
} from "./workflow-quick-action-menu";

vi.mock("@/lib/control-plane-client", () => ({
  onControlPlaneRecovery: vi.fn(() => () => {}),
  controlPlaneRequest: vi.fn(),
  controlPlaneSubscriptions: vi.fn(),
}));

Object.defineProperties(HTMLElement.prototype, {
  hasPointerCapture: { configurable: true, value: () => false },
  releasePointerCapture: { configurable: true, value: () => undefined },
  scrollIntoView: { configurable: true, value: () => undefined },
  setPointerCapture: { configurable: true, value: () => undefined },
});

const request = vi.mocked(controlPlaneRequest);
const subscriptions = vi.mocked(controlPlaneSubscriptions);
const resource: WorkflowMenuResource = {
  kind: "GITHUB_PIPELINE",
  id: "repository-1:run:44",
  repositoryId: "repository-1",
  sessionData: {
    repo: { id: "repository-1" },
    pipeline: { id: "44" },
  },
};

afterEach(() => {
  cleanup();
  request.mockReset();
  subscriptions.mockReset();
  vi.restoreAllMocks();
});

test("caches matching GitHub quick actions and launches them from menus", async () => {
  request.mockImplementation(async (query) => {
    if (query.includes("query WorkflowQuickActions")) {
      return {
        workflowQuickActions: [
          {
            id: "workflow-1",
            name: "Inspect run",
            description: "Inspect this pipeline",
            quickActionIconKey: "search",
            triggerChoices: [],
            hasPlainTrigger: true,
          },
        ],
      } as never;
    }
    if (query.includes("TriggerGitHubResourceWorkflow")) {
      return { triggerWorkflow: { id: "run-1" } } as never;
    }
    throw new Error(`Unexpected request: ${query}`);
  });
  subscriptions.mockReturnValue({ subscribe: vi.fn(() => vi.fn()) } as never);
  const onOpenLinked = vi.fn();
  const onError = vi.fn();

  render(
    <>
      {["first", "second"].map((key) => (
        <DropdownMenu key={key} modal={false} open>
          <DropdownMenuTrigger asChild>
            <Button>{key}</Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            <WorkflowResourceMenuItems
              onError={onError}
              onOpenLinked={onOpenLinked}
              resource={resource}
            />
          </DropdownMenuContent>
        </DropdownMenu>
      ))}
    </>,
  );

  expect(
    await screen.findAllByRole("menuitem", { name: "Inspect run" }),
  ).toHaveLength(2);
  expect(request).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining("query WorkflowQuickActions"),
    {
      kind: "GITHUB_ACTIONS",
      resourceKind: "GITHUB_PIPELINE",
      repositoryId: resource.repositoryId,
    },
    { signal: expect.any(AbortSignal) },
  );

  fireEvent.click(screen.getAllByRole("menuitem", { name: "Inspect run" })[0]!);
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      expect.stringContaining("TriggerGitHubResourceWorkflow"),
      {
        input: {
          workflowId: "workflow-1",
          sessionData: resource.sessionData,
          resourceKind: "GITHUB_PIPELINE",
          resourceId: "repository-1:run:44",
          subjectKey: "GITHUB_PIPELINE:repository-1:run:44",
          choice: null,
        },
      },
    ),
  );
  fireEvent.click(
    screen.getAllByRole("menuitem", { name: "Linked workflows" })[0]!,
  );
  expect(onOpenLinked).toHaveBeenCalledOnce();
});

const repair = {
  id: "repair",
  name: "Repair pipeline",
  description: "Fix failing steps",
  quickActionIconKey: "wrench",
  triggerChoices: [{ key: "diagnose", label: "Diagnose", description: "" }],
  hasPlainTrigger: true,
};

test("hides stale worktree actions while the repository or workflow definition changes", async () => {
  const subscribe = vi.fn().mockReturnValue(vi.fn());
  subscriptions.mockReturnValue({ subscribe } as never);
  request
    .mockResolvedValueOnce({ workflowQuickActions: [repair] })
    .mockResolvedValueOnce({
      workflowQuickActions: [{ ...repair, id: "other" }],
    })
    .mockResolvedValueOnce({ workflowQuickActions: [] });
  const { result, rerender } = renderHook(
    (repositoryId: string) =>
      useWorkflowQuickActions("FAILING_PIPELINE", "WORKTREE", repositoryId),
    { initialProps: "repository-1" },
  );
  await waitFor(() => expect(result.current).toEqual([repair]));
  expect(request).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining("query WorkflowQuickActions"),
    {
      kind: "FAILING_PIPELINE",
      resourceKind: "WORKTREE",
      repositoryId: "repository-1",
    },
    { signal: expect.any(AbortSignal) },
  );

  rerender("repository-2");
  expect(result.current).toEqual([]);
  await waitFor(() => expect(result.current[0]?.id).toBe("other"));
  const { next } = subscribe.mock.calls[0]![1];
  const signal = request.mock.calls[1]![2]?.signal;
  act(() => next({ data: { workflowChanges: { definitionsChanged: false } } }));
  expect(request).toHaveBeenCalledTimes(2);
  expect(signal?.aborted).toBe(false);
  act(() => next({ data: { workflowChanges: { definitionsChanged: true } } }));
  expect(result.current).toEqual([]);
  expect(signal?.aborted).toBe(true);
  expect(request).toHaveBeenCalledTimes(3);
  expect(request.mock.calls[2]![2]?.signal?.aborted).toBe(false);
});

test.each([true, false])(
  "shows workflow choices in the menu on mobile and a submenu on desktop (mobile %s)",
  async (mobile) => {
    const media = window.matchMedia("(max-width: 767px)");
    vi.spyOn(window, "matchMedia").mockReturnValue({
      ...media,
      matches: mobile,
    });
    const onRun = vi.fn();
    render(
      <DropdownMenu modal={false} open>
        <DropdownMenuTrigger asChild>
          <Button>Quick actions</Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent>
          <WorkflowQuickActionMenuItems
            workflows={[repair]}
            triggering={null}
            onRun={onRun}
          />
        </DropdownMenuContent>
      </DropdownMenu>,
    );
    if (mobile) {
      expect(screen.getByRole("group", { name: repair.name })).toBeDefined();
    } else {
      fireEvent.click(screen.getByRole("menuitem", { name: repair.name }));
    }
    const diagnose = await screen.findByRole("menuitem", { name: "Diagnose" });
    expect(screen.getByRole("menuitem", { name: "Run" })).toBeDefined();
    expect(onRun).not.toHaveBeenCalled();
    fireEvent.click(diagnose);
    expect(onRun).toHaveBeenCalledExactlyOnceWith("repair", "diagnose");
  },
);
