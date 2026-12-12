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
  showWorktreeCountsInSidebar: true,
  showDirtyWorktreesInActionCenter: false,
  showDirtyWorktreesInSidebar: true,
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

test("dirty cards preserve the sidebar preference independently of the counters", async () => {
  request.mockResolvedValue({ actionCenterSettings: settings } as never);
  render(<ActionCenterSettingsCard />);
  const main = screen.getByRole("checkbox", {
    name: "Show dirty worktrees under Needs attention",
  });
  const sidebar = screen.getByRole("checkbox", {
    name: "Also show dirty worktrees in the sidebar",
  });
  await waitFor(() => expect(main.hasAttribute("disabled")).toBe(false));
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
          showDirtyWorktreesInActionCenter: true,
          showDirtyWorktreesInSidebar: false,
        },
      },
    ),
  );
});
