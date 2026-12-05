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
  ActiveAgentProvider,
  activeAgentStorageKey,
  useActiveAgent,
} from "@/components/active-agent/active-agent-provider";

import { BuildDataPage } from "./build-data-page";

vi.mock("@/lib/control-plane-client", () => ({
  onControlPlaneRecovery: vi.fn(() => vi.fn()),
  controlPlaneRequest: vi.fn(),
  controlPlaneSubscriptions: vi.fn(),
  onControlPlaneConnected: vi.fn(() => vi.fn()),
}));

vi.mock("@/i18n/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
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
}));

const request = vi.mocked(controlPlaneRequest);
const subscriptions = vi.mocked(controlPlaneSubscriptions);

const agent = {
  id: "agent-1",
  name: "Builder",
  hostname: "builder.local",
  version: "0.1.0",
  osVersion: "macOS",
  architecture: "arm64",
  capabilities: ["buildData.scan", "buildData.size", "buildData.delete"],
  baseRepoDirectory: "/Repos",
  derivedDataLocationMode: "DEFAULT",
  derivedDataPath: null,
  connectionStatus: "ONLINE",
  ipAddress: null,
  lastSeenAt: new Date().toISOString(),
  disconnectedAt: null,
  createdAt: new Date(0).toISOString(),
};

function collection(operation: "IDLE" | "SIZING" | "DELETING" = "IDLE") {
  return {
    id: "collection-1",
    status: "COMPLETED",
    createdAt: new Date(0).toISOString(),
    deadlineAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    progress: {
      eligibleCount: 1,
      finishedCount: 1,
      successfulCount: 1,
      agents: [
        {
          agent,
          status: "SUCCEEDED",
          jobId: "scan-1",
          error: null,
          warnings: [],
        },
      ],
    },
    entries: [
      {
        id: "entry-1",
        name: "App-hash",
        kind: "PROJECT",
        canDelete: true,
        status: "READY",
        workspacePath: "/Repos/App/App.xcodeproj",
        worktreeId: "worktree-1",
        worktreePath: "App",
        sizeBytes: null,
        operation,
        error: null,
        locked: false,
        agent,
      },
      {
        id: "entry-2",
        name: "Starting-hash",
        kind: "PENDING",
        canDelete: true,
        status: "PENDING",
        workspacePath: null,
        worktreeId: null,
        worktreePath: null,
        sizeBytes: null,
        operation: "IDLE",
        error: null,
        locked: true,
        agent,
      },
      {
        id: "entry-3",
        name: "iOS 26.0",
        kind: "DEVICE_SUPPORT",
        canDelete: true,
        status: "READY",
        workspacePath: null,
        worktreeId: null,
        worktreePath: null,
        sizeBytes: null,
        operation: "IDLE",
        error: null,
        locked: false,
        agent,
      },
    ],
  };
}

function androidCollection() {
  const snapshot = collection();
  const base = snapshot.entries[0];
  return {
    ...snapshot,
    entries: [
      {
        ...base,
        id: "managed-android",
        name: "Android Gradle cache",
        kind: "GRADLE_PROJECT",
      },
      {
        ...base,
        id: "android-app",
        name: "build",
        kind: "ANDROID_DIRECTORY",
        androidDirectoryKind: "MODULE_BUILD_OUTPUT",
        directoryPath: "android/app/build",
      },
      {
        ...base,
        id: "android-idea",
        name: ".idea",
        kind: "ANDROID_DIRECTORY",
        androidDirectoryKind: "PROJECT_IDE_SETTINGS",
        directoryPath: "android/.idea",
        canDelete: false,
        workspacePath: "/Repos/Standalone",
        worktreeId: null,
        worktreePath: null,
      },
      {
        ...base,
        id: "gradle-user-cache",
        name: "caches",
        kind: "ANDROID_DIRECTORY",
        status: "SHARED_CACHE",
        androidDirectoryKind: "GRADLE_USER_CACHE",
        directoryPath: "/Users/build/.gradle/caches",
        canDelete: false,
        workspacePath: null,
        worktreeId: null,
        worktreePath: null,
        sizeBytes: 2 * 1024 ** 3,
      },
    ],
  };
}

function SelectOtherAgent() {
  const { selectAgent } = useActiveAgent();
  return (
    <button onClick={() => selectAgent("other-agent")} type="button">
      Make other agent active
    </button>
  );
}

describe("BuildDataPage", () => {
  beforeEach(() => {
    Object.defineProperties(HTMLElement.prototype, {
      hasPointerCapture: { configurable: true, value: () => false },
      releasePointerCapture: { configurable: true, value: () => undefined },
      setPointerCapture: { configurable: true, value: () => undefined },
    });
    subscriptions.mockReturnValue({ subscribe: vi.fn(() => vi.fn()) } as never);
    request.mockImplementation(async (query) => {
      const operation = String(query);
      if (operation.includes("DerivedDataDeletionHistory")) {
        return {
          derivedDataDeletionHistory: { items: [], nextCursor: null },
        } as never;
      }
      if (operation.includes("calculateDerivedDataSizes")) {
        return { calculateDerivedDataSizes: collection("SIZING") } as never;
      }
      if (operation.includes("deleteDerivedDataEntries")) {
        return { deleteDerivedDataEntries: collection("DELETING") } as never;
      }
      if (operation.includes("refreshDerivedData")) {
        return { refreshDerivedData: collection() } as never;
      }
      if (operation.includes("query DerivedDataCollection")) {
        return { derivedDataCollection: collection() } as never;
      }
      throw new Error(`Unexpected operation: ${operation}`);
    });
  });

  afterEach(() => {
    cleanup();
    localStorage.removeItem(activeAgentStorageKey("build-data-scope-test"));
    vi.useRealTimers();
    request.mockReset();
    subscriptions.mockReset();
  });

  test("follows the active agent for scans, history, and operations while dropping stale results", async () => {
    const other = { ...agent, id: "other-agent", name: "Other Mac" };
    const snapshot = collection();
    const scoped = {
      ...snapshot,
      id: "other-collection",
      progress: {
        ...snapshot.progress,
        agents: [{ ...snapshot.progress.agents[0], agent: other }],
      },
      entries: [
        {
          ...snapshot.entries[2],
          id: "apple-tv-support",
          name: "Apple TV symbols",
          agent: other,
          deviceSupportPlatform: "tvOS",
        },
      ],
    };
    let finishOriginal!: (value: {
      refreshDerivedData: typeof snapshot;
    }) => void;
    const original = new Promise<{ refreshDerivedData: typeof snapshot }>(
      (resolve) => {
        finishOriginal = resolve;
      },
    );
    const fallback = request.getMockImplementation()!;
    request.mockImplementation(async (query, variables, options) => {
      if (String(query).includes("query ActiveAgentOptions"))
        return { agents: [agent, other] } as never;
      if (String(query).includes("mutation RefreshDerivedData")) {
        if (variables?.agentId === other.id)
          return { refreshDerivedData: scoped } as never;
        return original as never;
      }
      if (String(query).includes("mutation ClearDerivedDataDeletionHistory"))
        return { clearDerivedDataDeletionHistory: 1 } as never;
      if (
        String(query).includes("query DerivedDataDeletionHistory") &&
        variables?.agentId === other.id
      ) {
        return {
          derivedDataDeletionHistory: {
            items: [
              {
                id: "deleted-other",
                agentId: other.id,
                agentName: other.name,
                folderName: "Other deleted folder",
                worktreeId: null,
                worktreePath: null,
                source: "USER",
                entryKind: "GRADLE_PROJECT",
                deletedAt: new Date(0).toISOString(),
              },
            ],
            nextCursor: null,
          },
        } as never;
      }
      if (String(query).includes("mutation BuildDataOperation"))
        return { calculateDerivedDataSizes: scoped } as never;
      return fallback(query, variables, options);
    });
    localStorage.setItem(
      activeAgentStorageKey("build-data-scope-test"),
      JSON.stringify({
        activeAgentId: null,
        pageAgents: { "build-data": agent.id },
      }),
    );
    render(
      <ActiveAgentProvider userId="build-data-scope-test">
        <SelectOtherAgent />
        <BuildDataPage />
      </ActiveAgentProvider>,
    );
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        expect.stringContaining("mutation RefreshDerivedData"),
        expect.objectContaining({ agentId: agent.id }),
        expect.anything(),
      ),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Make other agent active" }),
    );
    await screen.findByText("Apple TV symbols");
    expect(screen.getByText("tvOS")).toBeTruthy();
    const gradleDeletion = await screen.findByRole("row", {
      name: /Other deleted folder/,
    });
    expect(within(gradleDeletion).getByText("Gradle Build Data")).toBeTruthy();
    await act(async () => finishOriginal({ refreshDerivedData: snapshot }));
    expect(screen.queryByText("App-hash")).toBeNull();
    expect(
      screen
        .getByRole("link", { name: "Manage simulators" })
        .getAttribute("href"),
    ).toBe("/system/simulators");
    fireEvent.click(screen.getByRole("button", { name: "Calculate sizes" }));
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        expect.stringContaining("mutation BuildDataOperation"),
        expect.objectContaining({
          collectionId: scoped.id,
          entryIds: ["apple-tv-support"],
        }),
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Clear history" }));
    fireEvent.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Clear history",
      }),
    );
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        expect.stringContaining("mutation ClearDerivedDataDeletionHistory"),
        { agentId: other.id },
      ),
    );
  });

  test("reconciles cleared history when a scan refresh happens before the clear completes", async () => {
    let finishClear!: () => void;
    const pendingClear = new Promise<void>((resolve) => {
      finishClear = resolve;
    });
    let history = [
      {
        id: "deleted-app",
        agentId: agent.id,
        agentName: agent.name,
        folderName: "Deleted app cache",
        worktreeId: null,
        worktreePath: null,
        source: "USER",
        entryKind: "PROJECT",
        deletedAt: new Date(0).toISOString(),
      },
    ];
    const fallback = request.getMockImplementation()!;
    request.mockImplementation(async (query, ...args) => {
      if (query.includes("mutation ClearDerivedDataDeletionHistory")) {
        await pendingClear;
        history = [];
        return { clearDerivedDataDeletionHistory: 1 } as never;
      }
      if (query.includes("query DerivedDataDeletionHistory"))
        return {
          derivedDataDeletionHistory: { items: history, nextCursor: null },
        } as never;
      return fallback(query, ...args);
    });

    render(<BuildDataPage />);
    await screen.findByText("Deleted app cache");
    fireEvent.click(screen.getByRole("button", { name: "Clear history" }));
    fireEvent.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Clear history",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() =>
      expect(
        request.mock.calls.filter(([query]) =>
          query.includes("mutation RefreshDerivedData"),
        ),
      ).toHaveLength(2),
    );
    await act(async () => finishClear());

    await screen.findByText("No build data has been deleted yet.");
    expect(screen.queryByText("Deleted app cache")).toBeNull();
  });

  test("dispatches a confirmed queued deletion to its original collection after switching agents", async () => {
    const other = { ...agent, id: "other-agent", name: "Other Mac" };
    const snapshot = collection();
    let releaseQueue!: () => void;
    const queue = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });
    const dispatchDelete = vi.fn();
    const fallback = request.getMockImplementation()!;
    request.mockImplementation(async (query, variables, options) => {
      if (query.includes("query ActiveAgentOptions"))
        return { agents: [agent, other] } as never;
      if (
        query.includes("mutation RefreshDerivedData") &&
        variables?.agentId === other.id
      )
        return {
          refreshDerivedData: {
            ...snapshot,
            id: "other-collection",
            entries: [
              { ...snapshot.entries[0], name: "Other cache", agent: other },
            ],
          },
        } as never;
      if (query.includes("deleteDerivedDataEntries")) {
        await queue;
        if (options?.cancelBeforeDispatch) options.signal?.throwIfAborted();
        dispatchDelete(variables);
      }
      return fallback(query, variables, options);
    });

    render(
      <ActiveAgentProvider userId="build-data-scope-test">
        <SelectOtherAgent />
        <BuildDataPage />
      </ActiveAgentProvider>,
    );
    await screen.findByText("App-hash");
    fireEvent.click(screen.getByRole("checkbox", { name: "Select App-hash" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete selected" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    fireEvent.click(
      screen.getByRole("button", { name: "Make other agent active" }),
    );
    await screen.findByText("Other cache");
    await act(async () => releaseQueue());

    expect(dispatchDelete).toHaveBeenCalledWith(
      expect.objectContaining({
        collectionId: snapshot.id,
        entryIds: ["entry-1"],
      }),
    );
    expect(screen.queryByText("App-hash")).toBeNull();
  });

  test.each(["IDLE", "SIZING", "DELETING"] as const)(
    "polls only outstanding collection work (%s) and stops after the final snapshot",
    async (operation) => {
      vi.useFakeTimers();
      const original = request.getMockImplementation()!;
      request.mockImplementation(async (query, ...args) => {
        if (String(query).includes("refreshDerivedData"))
          return { refreshDerivedData: collection(operation) } as never;
        if (String(query).includes("query DerivedDataCollection"))
          return { derivedDataCollection: collection(operation) } as never;
        return original(query, ...args);
      });
      let publish: ((value: unknown) => void) | undefined;
      subscriptions.mockReturnValue({
        subscribe: (
          payload: { query: string },
          sink: { next: (value: unknown) => void },
        ) => {
          if (
            payload.query.includes("subscription DerivedDataCollectionChanged")
          )
            publish = sink.next;
          return vi.fn();
        },
      } as never);
      render(<BuildDataPage />);
      await act(() => vi.advanceTimersByTimeAsync(10));
      request.mockClear();
      await act(() => vi.advanceTimersByTimeAsync(6500));
      const polls = () =>
        request.mock.calls.filter(([query]) =>
          String(query).includes("query DerivedDataCollection"),
        );
      expect(polls()).toHaveLength(operation === "IDLE" ? 0 : 3);
      await act(async () =>
        publish?.({ data: { derivedDataCollectionChanged: collection() } }),
      );
      request.mockClear();
      await act(() => vi.advanceTimersByTimeAsync(4500));
      expect(polls()).toHaveLength(0);
    },
  );

  test("a late start response cannot restart polling after a completed subscription snapshot", async () => {
    vi.useFakeTimers();
    const original = request.getMockImplementation()!;
    let finishStart: ((value: unknown) => void) | undefined;
    request.mockImplementation((query, ...args) =>
      String(query).includes("refreshDerivedData")
        ? (new Promise((resolve) => {
            finishStart = resolve;
          }) as never)
        : original(query, ...args),
    );
    let publish: ((value: unknown) => void) | undefined;
    subscriptions.mockReturnValue({
      subscribe: (
        payload: { query: string },
        sink: { next: (value: unknown) => void },
      ) => {
        if (payload.query.includes("subscription DerivedDataCollectionChanged"))
          publish = sink.next;
        return vi.fn();
      },
    } as never);
    render(<BuildDataPage />);
    await act(async () =>
      publish?.({ data: { derivedDataCollectionChanged: collection() } }),
    );
    await act(async () =>
      finishStart?.({
        refreshDerivedData: { ...collection(), status: "COLLECTING" },
      }),
    );
    await act(() => vi.advanceTimersByTimeAsync(6500));
    expect(
      request.mock.calls.filter(([query]) =>
        String(query).includes("query DerivedDataCollection"),
      ),
    ).toHaveLength(0);
    expect(screen.getByText("App-hash")).toBeTruthy();
  });

  test("scans on load, links matched worktrees, and calculates sizes on demand", async () => {
    render(<BuildDataPage />);

    expect(await screen.findByText("App-hash")).toBeDefined();
    expect(screen.getByRole("link", { name: "App" }).getAttribute("href")).toBe(
      "/dashboard/worktrees/worktree-1",
    );
    expect(screen.getByText("Build starting")).toBeDefined();
    for (const agentLink of screen.getAllByRole("link", { name: "Builder" })) {
      expect(agentLink.className).toContain("hover:bg-muted");
    }
    expect(screen.getByText("Locked").getAttribute("data-variant")).toBe(
      "success",
    );

    fireEvent.click(screen.getByRole("button", { name: "Calculate sizes" }));
    await waitFor(() =>
      expect(
        request.mock.calls.some(([query]) =>
          String(query).includes("calculateDerivedDataSizes"),
        ),
      ).toBe(true),
    );
  });

  test("includes Android checkout and shared directories in inventory, history, and sizing", async () => {
    const fallback = request.getMockImplementation()!;
    request.mockImplementation(async (query, ...args) => {
      if (query.includes("mutation RefreshDerivedData"))
        return { refreshDerivedData: androidCollection() } as never;
      if (query.includes("query DerivedDataDeletionHistory"))
        return {
          derivedDataDeletionHistory: {
            items: [
              {
                id: "deleted-android",
                agentName: agent.name,
                folderName: "android/core/build",
                worktreePath: "App",
                source: "USER",
                entryKind: "ANDROID_DIRECTORY",
                deletedAt: new Date(0).toISOString(),
              },
            ],
            nextCursor: null,
          },
        } as never;
      return fallback(query, ...args);
    });

    render(<BuildDataPage />);

    const project = await screen.findByRole("region", {
      name: "Project directories and managed caches",
    });
    expect(within(project).getByText("Managed Gradle cache")).toBeDefined();
    const moduleRow = within(project).getByRole("row", {
      name: /android\/app\/build/,
    });
    expect(within(moduleRow).getByText("Module build output")).toBeDefined();
    expect(
      within(moduleRow).getByRole("link", { name: "App" }).getAttribute("href"),
    ).toBe("/dashboard/worktrees/worktree-1");
    expect(within(project).getByText("/Repos/Standalone")).toBeDefined();

    const shared = screen.getByRole("region", { name: "Shared directories" });
    expect(
      within(shared).getByText("/Users/build/.gradle/caches"),
    ).toBeDefined();
    expect(within(shared).getByText("2 GiB")).toBeDefined();
    expect(within(shared).queryByRole("checkbox")).toBeNull();
    expect(within(shared).queryByRole("button")).toBeNull();

    const historyRow = await screen.findByRole("row", {
      name: /android\/core\/build/,
    });
    expect(within(historyRow).getByText("Android Build Data")).toBeDefined();
    expect(request).toHaveBeenCalledWith(
      expect.stringContaining("entries(includeAndroidDirectories: true)"),
      expect.anything(),
      expect.anything(),
    );
    const historyQuery = request.mock.calls.find(([query]) =>
      query.includes("query DerivedDataDeletionHistory"),
    )?.[0];
    expect(historyQuery).toContain("includeAndroidDirectories: true");

    fireEvent.click(screen.getByRole("button", { name: "Calculate sizes" }));
    expect(request).toHaveBeenCalledWith(
      expect.stringContaining("calculateDerivedDataSizes"),
      expect.objectContaining({
        entryIds: [
          "managed-android",
          "android-app",
          "android-idea",
          "gradle-user-cache",
        ],
      }),
    );
  });

  test("excludes read-only Android folders from bulk deletion", async () => {
    const fallback = request.getMockImplementation()!;
    request.mockImplementation(async (query, ...args) =>
      query.includes("mutation RefreshDerivedData")
        ? ({ refreshDerivedData: androidCollection() } as never)
        : fallback(query, ...args),
    );

    render(<BuildDataPage />);

    const readOnly = await screen.findByRole("row", {
      name: /android\/\.idea/,
    });
    expect(within(readOnly).getByText("Read-only")).toBeDefined();
    expect(within(readOnly).queryByRole("checkbox")).toBeNull();
    expect(within(readOnly).queryByRole("button")).toBeNull();

    fireEvent.click(
      screen.getByRole("checkbox", {
        name: "Select all eligible Android entries",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Delete selected" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    expect(request).toHaveBeenCalledWith(
      expect.stringContaining("deleteDerivedDataEntries"),
      expect.objectContaining({ entryIds: ["managed-android", "android-app"] }),
    );
  });

  test("requires inline confirmation before deleting a row", async () => {
    render(<BuildDataPage />);
    await screen.findByText("App-hash");

    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Actions for App-hash" }),
      {
        button: 0,
        ctrlKey: false,
        pointerType: "mouse",
      },
    );
    expect(screen.getByRole("menu").className).toContain("w-48");
    expect(
      screen.getByRole("menuitem", { name: "Lock from cleanup" }),
    ).toBeDefined();
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    const confirm = screen.getByRole("menuitem", { name: "Confirm" });
    expect(confirm.getAttribute("data-variant")).toBe("destructive");
    expect(
      request.mock.calls.some(([query]) =>
        String(query).includes("deleteDerivedDataEntries"),
      ),
    ).toBe(false);

    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("menuitem", { name: "Confirm" })).toBeNull(),
    );
    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Actions for App-hash" }),
      {
        button: 0,
        ctrlKey: false,
        pointerType: "mouse",
      },
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    const reopenedConfirm = screen.getByRole("menuitem", { name: "Confirm" });

    fireEvent.click(reopenedConfirm);
    await waitFor(() =>
      expect(
        request.mock.calls.some(([query]) =>
          String(query).includes("deleteDerivedDataEntries"),
        ),
      ).toBe(true),
    );
  });

  test("uses the same inline confirmation for bulk deletion", async () => {
    render(<BuildDataPage />);
    await screen.findByText("App-hash");

    fireEvent.click(screen.getByRole("checkbox", { name: "Select App-hash" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete selected" }));
    const confirm = screen.getByRole("button", { name: "Confirm" });
    expect(confirm.getAttribute("data-variant")).toBe("destructive");
    expect(
      request.mock.calls.some(([query]) =>
        String(query).includes("deleteDerivedDataEntries"),
      ),
    ).toBe(false);

    fireEvent.click(confirm);
    await waitFor(() =>
      expect(
        request.mock.calls.some(([query]) =>
          String(query).includes("deleteDerivedDataEntries"),
        ),
      ).toBe(true),
    );
  });
});
