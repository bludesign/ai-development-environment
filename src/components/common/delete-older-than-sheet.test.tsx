import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { createTranslator } from "use-intl/core";

import en from "../../../messages/en.json";
import { DeleteOlderThanSheet } from "./delete-older-than-sheet";

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("@/lib/control-plane-client", () => ({ controlPlaneRequest: request }));
vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () =>
    createTranslator({ locale: "en", messages: en.ageCleanup }),
}));

afterEach(() => {
  cleanup();
  request.mockReset();
});

const scope = { resource: "SESSIONS" as const, runs: { archive: "ARCHIVED" } };
const cutoff = "2026-10-01T12:00:00.000Z";
function preview(token: string, label: string, totalCount = 1) {
  return {
    previewDeleteOlderThan: {
      token,
      cutoff,
      totalCount,
      excludedCount: 0,
      consoleCount: 0,
      analyticsCount: 0,
      items: [{ id: label, label, timestamp: cutoff }],
    },
  };
}

function open() {
  const refresh = vi.fn();
  render(
    <DeleteOlderThanSheet
      scope={scope}
      filters={["Archived"]}
      onChanged={refresh}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Delete older than…" }));
  return refresh;
}

test("pages within the reviewed selection and submits its fixed token once", async () => {
  request
    .mockResolvedValueOnce(preview("first", "Session A", 2))
    .mockResolvedValueOnce(preview("first", "Session B", 2))
    .mockResolvedValueOnce({
      deleteOlderThan: {
        deletedCount: 1,
        queuedCount: 1,
        failedCount: 0,
        error: null,
      },
    });
  const refresh = open();
  expect(await screen.findByText("Session A")).toBeTruthy();
  expect(screen.getByText("Archived")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Load more" }));
  expect(await screen.findByText("Session B")).toBeTruthy();
  expect(request.mock.calls[1][1]).toEqual({
    input: { ...scope, days: 30 },
    previewToken: "first",
    offset: 1,
  });
  fireEvent.click(screen.getByRole("button", { name: "Delete 2 records" }));
  expect(
    await screen.findByText("1 run queued for native deletion."),
  ).toBeTruthy();
  expect(request.mock.calls[2][1]).toEqual({
    input: { ...scope, days: 30 },
    previewToken: "first",
  });
  expect(refresh).toHaveBeenCalledTimes(1);
});

test("blocks an invalid age and requires a fresh review after a stale confirmation", async () => {
  const stale = Object.assign(new Error("Preview changed"), {
    code: "STALE_PREVIEW",
  });
  request
    .mockResolvedValueOnce(preview("first", "First"))
    .mockResolvedValueOnce(preview("second", "Second"))
    .mockRejectedValueOnce(stale)
    .mockResolvedValueOnce(preview("third", "Third"));
  const refresh = open();
  expect(await screen.findByText("First")).toBeTruthy();
  fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "-1" } });
  expect(screen.queryByRole("button", { name: "Delete 1 record" })).toBeNull();
  expect(
    screen.getByText("Enter a positive whole number of days."),
  ).toBeTruthy();
  fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "7" } });
  expect(await screen.findByText("Second")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Delete 1 record" }));
  expect(await screen.findByText("Third")).toBeTruthy();
  expect(screen.queryByText("Second")).toBeNull();
  expect(request.mock.calls[2][1]).toEqual({
    input: { ...scope, days: 7 },
    previewToken: "second",
  });
  await waitFor(() => expect(request).toHaveBeenCalledTimes(4));
  expect(refresh).not.toHaveBeenCalled();
});
