// @vitest-environment node
import { setImmediate } from "node:timers/promises";
import { expect, test, vi } from "vitest";
import {
  ACTION_CENTER_CHANGED_TOPIC,
  ACTION_CENTER_SETTINGS_CHANGED_TOPIC,
  WORKTREE_CHANGED_TOPIC,
  agentEventBus,
} from "@/services/agent-control";
import { ACTION_CENTER_DEFAULTS } from "./action-center-requests";
import { ActionCenterService } from "./action-center.service";

const signal = { actionCenterChanged: true };
function scan(worktreeId: string | null) {
  agentEventBus.publish(WORKTREE_CHANGED_TOPIC, {
    worktreeOverviewChanged: { worktreeId, codebaseId: "codebase" },
  });
}

test("subscribers receive worktree changes as ordinary Action Center signals", async () => {
  const service = new ActionCenterService();
  const settings = vi.spyOn(service, "settings").mockResolvedValue({
    ...ACTION_CENTER_DEFAULTS,
    showDirtyWorktreesInActionCenter: true,
    showDirtyWorktreesInSidebar: false,
  });
  const changes = service.subscribe();
  try {
    // Both full inventory scans and individual checkout updates affect the queue.
    scan(null);
    scan("checkout");
    expect((await changes.next()).value).toEqual(signal);
    expect((await changes.next()).value).toEqual(signal);
    expect(settings).toHaveBeenCalledTimes(1);
  } finally {
    await changes.return?.();
  }
});

test("a temporary settings failure does not stop Action Center updates", async () => {
  const service = new ActionCenterService();
  const settings = vi
    .spyOn(service, "settings")
    .mockRejectedValueOnce(new Error("database busy"))
    .mockResolvedValue(ACTION_CENTER_DEFAULTS);
  const changes = service.subscribe();
  try {
    scan(null);
    expect((await changes.next()).value).toEqual(signal);
    scan(null);
    agentEventBus.publish(ACTION_CENTER_CHANGED_TOPIC, signal);
    expect((await changes.next()).value).toEqual(signal);
    expect(settings).toHaveBeenCalledTimes(2);
  } finally {
    await changes.return?.();
  }
});

test("an open subscription follows preference changes without double notifications", async () => {
  const service = new ActionCenterService();
  const settings = vi
    .spyOn(service, "settings")
    .mockResolvedValue(ACTION_CENTER_DEFAULTS);
  const changes = service.subscribe();
  const saved = (dirty: boolean, withoutRequest: boolean) => {
    agentEventBus.publish(ACTION_CENTER_SETTINGS_CHANGED_TOPIC, {
      actionCenterSettingsChanged: {
        showDirtyWorktreesInActionCenter: dirty,
        showWorktreesWithoutRequestInActionCenter: withoutRequest,
      },
    });
    agentEventBus.publish(ACTION_CENTER_CHANGED_TOPIC, signal);
  };
  try {
    scan("disabled");
    saved(true, false);
    scan("dirty-enabled");
    saved(false, true);
    scan("without-request-enabled");
    saved(false, false);
    scan(null);
    for (let i = 0; i < 5; ++i)
      expect((await changes.next()).value).toEqual(signal);
    expect(settings).toHaveBeenCalledTimes(1);
    // Let any extra queued events resolve before closing the pending read.
    const pending = changes.next();
    await setImmediate();
    await changes.return?.();
    expect((await pending).done).toBe(true);
  } finally {
    await changes.return?.();
  }
});
