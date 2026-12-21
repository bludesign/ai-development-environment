import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { controlPlaneRequest } from "@/lib/control-plane-client";
import { ActionCenterSettingsCard } from "./action-center-settings";

vi.mock("@/lib/control-plane-client", () => ({ controlPlaneRequest: vi.fn() }));
const request = vi.mocked(controlPlaneRequest);
afterEach(() => vi.clearAllMocks());

const settings = {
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

test("loads enabled defaults and saves the confirmation and both counter switches", async () => {
  request.mockResolvedValue({ actionCenterSettings: settings } as never);
  render(<ActionCenterSettingsCard />);
  const save = screen.getByRole("button", { name: "Save settings" });
  await waitFor(() => expect(save.hasAttribute("disabled")).toBe(false));
  for (const name of [
    "Confirm before clearing all notifications",
    "Show pull/merge request and Actions/Pipelines counters",
    "Show Dirty and Off Main counters",
  ]) {
    const checkbox = screen.getByRole("checkbox", { name });
    expect(checkbox.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(checkbox);
  }
  fireEvent.click(save);
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      expect.stringContaining("mutation SaveActionCenterSettings"),
      {
        input: {
          ...settings,
          confirmClearAllNotifications: false,
          showIntegrationCountsInSidebar: false,
          showWorktreeCountsInSidebar: false,
        },
      },
    ),
  );
});

test.each([
  {
    mainKey: "showDirtyWorktreesInActionCenter",
    sidebarKey: "showDirtyWorktreesInSidebar",
    mainLabel: "Show dirty worktrees under needs attention",
    sidebarLabel: "Also show dirty worktrees in the sidebar",
  },
  {
    mainKey: "showWorktreesWithoutRequestInActionCenter",
    sidebarKey: "showWorktreesWithoutRequestInSidebar",
    mainLabel:
      "Show off-main worktrees with commits and no open PR/MR under needs attention",
    sidebarLabel: "Also show these worktrees in the sidebar",
  },
])(
  "$mainKey preserves its independent sidebar preference",
  async ({ mainKey, sidebarKey, mainLabel, sidebarLabel }) => {
    request.mockResolvedValue({ actionCenterSettings: settings } as never);
    render(<ActionCenterSettingsCard />);
    const main = screen.getByRole("checkbox", {
      name: mainLabel,
    });
    const sidebar = screen.getByRole("checkbox", {
      name: sidebarLabel,
    });
    await waitFor(() => expect(main.hasAttribute("disabled")).toBe(false));
    expect(request.mock.calls[0]?.[0]).toContain(mainKey);
    expect(request.mock.calls[0]?.[0]).toContain(sidebarKey);
    expect(main.getAttribute("aria-checked")).toBe("false");
    expect(sidebar.hasAttribute("disabled")).toBe(true);
    expect(sidebar.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(main);
    expect(sidebar.hasAttribute("disabled")).toBe(false);
    fireEvent.click(sidebar);
    fireEvent.click(main);
    expect(sidebar.hasAttribute("disabled")).toBe(true);
    expect(sidebar.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(main);
    expect(sidebar.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        expect.stringContaining("mutation SaveActionCenterSettings"),
        {
          input: {
            ...settings,
            [mainKey]: true,
            [sidebarKey]: false,
          },
        },
      ),
    );
  },
);

test("all pipelines overrides and preserves the checkout preference even when counters are hidden", async () => {
  request.mockResolvedValue({ actionCenterSettings: settings } as never);
  render(<ActionCenterSettingsCard />);
  const all = screen.getByRole("checkbox", { name: "Show all pipelines" });
  const checkouts = screen.getByRole("checkbox", {
    name: "Include checked-out branches",
  });
  await waitFor(() => expect(all.hasAttribute("disabled")).toBe(false));
  expect(all.getAttribute("aria-checked")).toBe("false");
  expect(checkouts.getAttribute("aria-checked")).toBe("false");
  fireEvent.click(screen.getByRole("checkbox", { name: /Show pull\/merge/ }));
  fireEvent.click(checkouts);
  fireEvent.click(all);
  expect(checkouts.hasAttribute("disabled")).toBe(true);
  expect(checkouts.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      expect.stringContaining("showAllPipelines includeCheckedOutBranches"),
      {
        input: {
          ...settings,
          showIntegrationCountsInSidebar: false,
          showAllPipelines: true,
          includeCheckedOutBranches: true,
        },
      },
    ),
  );
  await waitFor(() => expect(all.hasAttribute("disabled")).toBe(false));
  fireEvent.click(all);
  expect(checkouts.hasAttribute("disabled")).toBe(false);
  expect(checkouts.getAttribute("aria-checked")).toBe("true");
});
