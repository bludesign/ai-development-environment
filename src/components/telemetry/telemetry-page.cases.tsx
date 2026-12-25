import { serverUrlFixture } from "../../../test/fixtures/server-urls";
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

import type {
  TelemetryEntryView,
  TelemetrySettingsView,
} from "@/services/telemetry/types";

const request = vi.hoisted(() => vi.fn());
type TelemetryChange = {
  telemetryEntriesChanged?: { ids: string[]; reason: string };
  telemetrySettingsChanged?: { updatedAt: string };
};
const subscribe = vi.hoisted(() =>
  vi.fn<
    (
      operation: { query: string },
      sink: { next: (payload: { data: TelemetryChange }) => void },
    ) => () => void
  >(() => vi.fn()),
);
const copyText = vi.hoisted(() => vi.fn());

function subscription(field: keyof TelemetryChange) {
  const call = subscribe.mock.calls.find(([operation]) =>
    operation.query.includes(field),
  );
  if (!call) throw new Error(`Missing subscription for ${field}`);
  return call[1];
}

vi.mock("@/lib/control-plane-client", () => ({
  onControlPlaneRecovery: vi.fn(() => () => {}),
  controlPlaneRequest: request,
  controlPlaneSubscriptions: () => ({ subscribe }),
}));
vi.mock("@/lib/browser-utils", () => ({ copyText }));

import { TelemetryPage, telemetryApiDocumentation } from "./telemetry-page";

const defaultSettings: TelemetrySettingsView = {
  localBaseUrlOverride: null,
  remoteBaseUrlOverride: null,
  consoleCollectionEnabled: true,
  analyticsCollectionEnabled: true,
  consoleRowLimit: null,
  analyticsRowLimit: null,
  detectedLocalBaseUrl: "http://127.0.0.1:3000",
  detectedRemoteBaseUrl: "https://events.example.com",
  effectiveLocalBaseUrl: "http://127.0.0.1:3000",
  effectiveRemoteBaseUrl: "https://events.example.com",
  updatedAt: "2026-07-20T16:00:00.000Z",
};

const log: TelemetryEntryView = {
  id: "log-1",
  entryType: "CONSOLE",
  clientTime: "2026-07-20T16:30:00.000Z",
  receivedAt: "2026-07-20T16:30:01.000Z",
  deviceIp: "203.0.113.4",
  message: "Checkout completed",
  level: "info",
  category: "checkout",
  eventName: null,
  eventKind: null,
  screenName: null,
  buildId: "build-1",
  sessionId: "session-1",
  attributes: { device: { model: "iPhone" } },
  defaultParameters: {},
  additionalParameters: {},
  highlightColor: null,
  separatorKind: null,
  separatorName: null,
};

const separator: TelemetryEntryView = {
  ...log,
  id: "separator-1",
  entryType: "SEPARATOR",
  clientTime: "2026-07-20T16:29:00.000Z",
  receivedAt: "2026-07-20T16:29:00.000Z",
  message: null,
  level: null,
  category: null,
  deviceIp: null,
  buildId: null,
  sessionId: null,
  separatorKind: "MANUAL",
  separatorName: "Deploy",
};

let settings = defaultSettings;
let timelineItems: TelemetryEntryView[] = [log];

beforeEach(() => {
  vi.clearAllMocks();
  settings = defaultSettings;
  timelineItems = [log];
  global.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  request.mockImplementation(
    (
      operation: string,
      variables?: {
        input?: Partial<TelemetrySettingsView> & {
          preventRowLimitReduction?: boolean;
          columns?: string[];
          timeFormat?: "12" | "24";
          search?: string | null;
        };
        selection?: {
          ids?: string[];
          excludedIds?: string[];
          query?: unknown;
          includeSeparators?: boolean;
        };
      },
    ) => {
      if (operation.includes("query TelemetryConfiguration")) {
        return {
          telemetrySettings: settings,
          telemetryViewSettings: {
            view: "CONSOLE",
            columns: [
              "time",
              "level",
              "category",
              "message",
              "buildId",
              "sessionId",
            ],
            timeFormat: "12",
            activeColumnPresetId: null,
            activeSavedFilterId: null,
          },
          telemetryColumnPresets: [],
          telemetrySavedFilters: [],
          telemetryFacets: {
            level: ["info"],
            category: ["checkout"],
            deviceIp: ["203.0.113.4"],
            buildId: ["build-1"],
            sessionId: ["session-1"],
          },
          telemetryFields: [
            "message",
            "level",
            "category",
            "buildId",
            "sessionId",
            "attributes.device.model",
          ],
        };
      }
      if (operation.includes("query TelemetryTimeline")) {
        return {
          telemetryTimeline: {
            items: timelineItems,
            nextCursor: null,
            matchingCount: timelineItems.length,
            totalCount: timelineItems.length,
          },
        };
      }
      if (operation.includes("mutation CollectionSettings")) {
        const input = { ...variables?.input };
        delete input.preventRowLimitReduction;
        settings = { ...settings, ...input };
        return { saveTelemetrySettings: settings };
      }
      if (operation.includes("mutation SaveTelemetryViewSettings")) {
        return {
          saveTelemetryViewSettings: {
            view: "CONSOLE",
            columns: variables?.input?.columns ?? [
              "time",
              "level",
              "category",
              "message",
              "buildId",
              "sessionId",
            ],
            timeFormat: variables?.input?.timeFormat ?? "12",
            activeColumnPresetId: null,
            activeSavedFilterId: null,
          },
        };
      }
      if (operation.includes("mutation DeleteTelemetryEntry")) {
        const ids = new Set(variables?.selection?.ids ?? []);
        timelineItems = timelineItems.filter((item) => !ids.has(item.id));
        return { clearSelectedTelemetry: ids.size };
      }
      if (operation.includes("mutation ClearSelectedTelemetry")) {
        return { clearSelectedTelemetry: 1 };
      }
      throw new Error(`Unexpected operation: ${operation}`);
    },
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

export type TelemetryPageTestSection = "timeline" | "controls";

export function registerTelemetryPageTests(
  section: TelemetryPageTestSection,
): void {
  describe("TelemetryPage", () => {
    if (section === "timeline") {
      test("renders the console timeline, facets, counts, and expanded dictionaries", async () => {
        render(<TelemetryPage view="CONSOLE" />);

        expect(
          await screen.findByRole("heading", { name: "Console Logs" }),
        ).toBeTruthy();
        expect(await screen.findByText("Checkout completed")).toBeTruthy();
        expect(
          screen.getByText("Checkout completed").closest("td")?.className,
        ).toContain("py-1.5");
        expect(screen.getByText("1 of 1")).toBeTruthy();
        expect(screen.getByRole("button", { name: /^Level$/ })).toBeTruthy();
        expect(
          screen.getByRole("columnheader", { name: /^Message/ }),
        ).toBeTruthy();

        fireEvent.click(screen.getByText("Checkout completed"));
        expect(await screen.findByText("203.0.113.4")).toBeTruthy();
        expect(
          screen.getByRole("radio", { name: "Clear highlight" }).className,
        ).toContain("size-5");
        expect(
          screen.getByRole("radio", { name: "Clear highlight" }).className,
        ).toContain("min-w-5");
        expect(
          screen.getByText("Message", { selector: "p" }).parentElement
            ?.className,
        ).toContain("px-3");
        expect(
          screen.getByText("Highlight").parentElement?.parentElement?.className,
        ).toContain("px-3");
        expect(screen.getByText("device.model").className).toContain("pl-0.5");
        const addColumn = screen.getByRole("button", {
          name: "Add device.model column",
        });
        fireEvent.click(addColumn);
        const removeColumn = await screen.findByRole("button", {
          name: "Remove device.model column",
        });
        expect(
          screen.getByRole("columnheader", { name: /device\.model/ }),
        ).toBeTruthy();
        fireEvent.click(removeColumn);
        await waitFor(() =>
          expect(
            screen.queryByRole("button", {
              name: "Remove device.model column",
            }),
          ).toBeNull(),
        );
      });

      test("deletes one expanded entry and a persisted separator", async () => {
        timelineItems = [log, separator];
        render(<TelemetryPage view="CONSOLE" />);

        fireEvent.click(await screen.findByText("Checkout completed"));
        fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
        await waitFor(() =>
          expect(screen.queryByText("Checkout completed")).toBeNull(),
        );
        expect(request).toHaveBeenCalledWith(
          expect.stringContaining("mutation DeleteTelemetryEntry"),
          { selection: { ids: [log.id] } },
        );

        fireEvent.click(
          screen.getByRole("button", { name: "Delete separator Deploy" }),
        );
        await waitFor(() => expect(screen.queryByText("Deploy")).toBeNull());
        expect(request).toHaveBeenCalledWith(
          expect.stringContaining("mutation DeleteTelemetryEntry"),
          { selection: { ids: [separator.id] } },
        );
      });

      test("does not expand a row when a context-menu action is selected", async () => {
        render(<TelemetryPage view="CONSOLE" />);
        const message = await screen.findByText("Checkout completed");

        fireEvent.contextMenu(message);
        fireEvent.click(
          await screen.findByRole("menuitem", { name: "Copy value" }),
        );

        expect(copyText).toHaveBeenCalledWith("Checkout completed");
        expect(screen.queryByText("203.0.113.4")).toBeNull();
      });

      test("reconciles newly ingested entries from the live subscription", async () => {
        render(<TelemetryPage view="CONSOLE" />);
        await screen.findByText("Checkout completed");
        const liveLog = {
          ...log,
          id: "log-2",
          clientTime: "2026-07-20T16:31:00.000Z",
          receivedAt: "2026-07-20T16:31:01.000Z",
          message: "Live telemetry arrived",
        };
        timelineItems = [liveLog, log];
        const sink = subscription("telemetryEntriesChanged");

        await act(async () => {
          sink.next({
            data: {
              telemetryEntriesChanged: {
                ids: [liveLog.id],
                reason: "INGESTED",
              },
            },
          });
        });

        const liveMessage = await screen.findByText("Live telemetry arrived");
        expect(liveMessage.closest("tr")?.className).toContain("animate-in");
        expect(liveMessage.closest("tr")?.className).toContain("bg-primary/10");
        expect(screen.getByText("2 of 2")).toBeTruthy();

        fireEvent.click(screen.getByRole("button", { name: "Edit" }));
        for (const row of screen.getAllByRole("checkbox", {
          name: "Select row",
        })) {
          fireEvent.click(row);
        }
        timelineItems = [liveLog];
        await act(async () => {
          sink.next({
            data: { telemetryEntriesChanged: { ids: [], reason: "CLEARED" } },
          });
        });
        expect(await screen.findByText("1 of 1")).toBeTruthy();
        expect(screen.queryByText("Checkout completed")).toBeNull();
        fireEvent.click(screen.getByRole("button", { name: "Clear selected" }));
        expect(request).toHaveBeenCalledWith(
          expect.stringContaining("mutation ClearSelectedTelemetry"),
          { selection: { ids: [liveLog.id] } },
        );
      });

      test("sends text, glob, or regex search through the shared timeline input", async () => {
        render(<TelemetryPage view="CONSOLE" />);
        const search = await screen.findByRole("textbox", {
          name: "Search telemetry",
        });
        expect(search.className).toContain("dark:bg-transparent");
        expect(search.parentElement?.className).toContain("dark:bg-input/30");
        expect(
          screen.getByRole("combobox", { name: "Search mode" }).className,
        ).toContain("dark:bg-transparent");
        fireEvent.change(search, { target: { value: "Checkout" } });
        await waitFor(() =>
          expect(request).toHaveBeenCalledWith(
            expect.stringContaining("query TelemetryTimeline"),
            expect.objectContaining({
              input: expect.objectContaining({
                search: "Checkout",
                searchMode: "TEXT",
              }),
            }),
            expect.objectContaining({ signal: expect.any(AbortSignal) }),
          ),
        );
      });

      test("ignores a stale timeline response after the query changes", async () => {
        const originalRequest = request.getMockImplementation()!;
        const staleLog = {
          ...log,
          id: "stale-log",
          message: "Stale telemetry",
        };
        const currentLog = {
          ...log,
          id: "current-log",
          message: "Current telemetry",
        };
        type TimelineResponse = {
          telemetryTimeline: {
            items: TelemetryEntryView[];
            nextCursor: null;
            matchingCount: number;
            totalCount: number;
          };
        };
        let resolveStale!: (value: TimelineResponse) => void;
        const staleResponse = new Promise<TimelineResponse>((resolve) => {
          resolveStale = resolve;
        });
        request.mockImplementation((operation: string, variables?: unknown) => {
          if (operation.includes("query TelemetryTimeline")) {
            const search = (
              variables as { input?: { search?: string | null } } | undefined
            )?.input?.search;
            if (search === "stale") return staleResponse;
            if (search === "current") {
              return {
                telemetryTimeline: {
                  items: [currentLog],
                  nextCursor: null,
                  matchingCount: 1,
                  totalCount: 1,
                },
              };
            }
          }
          return originalRequest(operation, variables);
        });
        render(<TelemetryPage view="CONSOLE" />);
        await screen.findByText("Checkout completed");
        const search = screen.getByRole("textbox", {
          name: "Search telemetry",
        });

        fireEvent.change(search, { target: { value: "stale" } });
        await waitFor(() =>
          expect(request).toHaveBeenCalledWith(
            expect.stringContaining("query TelemetryTimeline"),
            expect.objectContaining({
              input: expect.objectContaining({ search: "stale" }),
            }),
            expect.objectContaining({ signal: expect.any(AbortSignal) }),
          ),
        );
        fireEvent.change(search, { target: { value: "current" } });
        expect(await screen.findByText("Current telemetry")).toBeTruthy();
        await act(async () => {
          resolveStale({
            telemetryTimeline: {
              items: [staleLog],
              nextCursor: null,
              matchingCount: 1,
              totalCount: 1,
            },
          });
        });

        expect(screen.queryByText("Stale telemetry")).toBeNull();
        expect(screen.getByText("Current telemetry")).toBeTruthy();
      });
    }

    if (section === "controls") {
      test("confirms new limits before trimming and refreshes the saved timeline", async () => {
        timelineItems = [log, { ...log, id: "old", message: "Old log" }];
        render(<TelemetryPage view="UNIFIED" />);
        await screen.findByText("2 of 2");
        fireEvent.click(screen.getByRole("button", { name: "Edit" }));
        fireEvent.click(
          within(screen.getByText("Old log").closest("tr")!).getByRole(
            "checkbox",
          ),
        );
        expect(screen.getByText("1 selected")).toBeTruthy();
        fireEvent.click(screen.getByTitle("Settings"));
        const dialog = within(await screen.findByRole("dialog"));
        expect(dialog.getAllByPlaceholderText("Unlimited")).toHaveLength(2);
        const save = dialog.getByRole("button", { name: "Save settings" });
        expect(save.hasAttribute("disabled")).toBe(true);
        const consoleInput = dialog.getByLabelText("Console log limit (rows)");
        for (const value of ["0", "-2", "3.5", "1e3", "2147483648"]) {
          fireEvent.change(consoleInput, { target: { value } });
          expect(dialog.getByRole("alert").textContent).toContain(
            "whole number",
          );
          expect(save.hasAttribute("disabled")).toBe(true);
        }
        fireEvent.change(consoleInput, { target: { value: "1" } });
        fireEvent.change(
          dialog.getByLabelText("Analytics event limit (rows)"),
          {
            target: { value: "2147483647" },
          },
        );
        fireEvent.click(save);
        const warning = within(await screen.findByRole("alertdialog"));
        expect(
          warning.getByText(/immediately and permanently delete/),
        ).toBeTruthy();
        fireEvent.click(warning.getByRole("button", { name: "Cancel" }));
        expect(settings).toBe(defaultSettings);
        timelineItems = [log];
        fireEvent.click(save);
        fireEvent.click(
          await screen.findByRole("button", { name: "Apply limits" }),
        );
        expect(await screen.findByText("1 of 1")).toBeTruthy();
        expect(screen.queryByText("Old log")).toBeNull();
        expect(
          screen
            .getByRole("button", { name: "Clear selected" })
            .hasAttribute("disabled"),
        ).toBe(true);
        fireEvent.click(screen.getByRole("button", { name: "Export" }));
        expect(
          await screen.findByText(
            "Export every row matching the current search and filters.",
          ),
        ).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Close" }));
        expect(request).toHaveBeenCalledWith(
          expect.stringContaining("saveTelemetrySettings"),
          {
            input: { consoleRowLimit: 1, analyticsRowLimit: 2147483647 },
            origin: window.location.origin,
          },
        );
        fireEvent.click(screen.getByTitle("Settings"));
        expect(await screen.findByDisplayValue("1")).toBeTruthy();
        expect(screen.getByDisplayValue("2147483647")).toBeTruthy();
      });

      test("confirms only submitted changes when a reverted limit changes on another device", async () => {
        settings = { ...settings, consoleRowLimit: 50, analyticsRowLimit: 100 };
        render(<TelemetryPage view="UNIFIED" />);
        await screen.findByText("1 of 1");
        fireEvent.click(screen.getByTitle("Settings"));
        const dialog = within(await screen.findByRole("dialog"));
        const analytics = dialog.getByDisplayValue("100");
        fireEvent.change(analytics, { target: { value: "200" } });
        fireEvent.change(analytics, { target: { value: "100" } });
        fireEvent.change(dialog.getByDisplayValue("50"), {
          target: { value: "25" },
        });
        fireEvent.click(dialog.getByRole("button", { name: "Save settings" }));
        const warning = within(await screen.findByRole("alertdialog"));

        settings = {
          ...settings,
          analyticsRowLimit: 1000,
          updatedAt: "2026-07-20T16:05:00.000Z",
        };
        await act(async () => {
          subscription("telemetrySettingsChanged").next({
            data: {
              telemetrySettingsChanged: { updatedAt: settings.updatedAt },
            },
          });
        });
        fireEvent.click(warning.getByRole("button", { name: "Apply limits" }));
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        expect(request).toHaveBeenCalledWith(
          expect.stringContaining("saveTelemetrySettings"),
          { input: { consoleRowLimit: 25 }, origin: window.location.origin },
        );
        expect(settings.analyticsRowLimit).toBe(1000);
      });

      test("updates untouched limits live without losing a draft and discards edits on cancel", async () => {
        render(<TelemetryPage view="CONSOLE" />);
        await screen.findByText("1 of 1");
        fireEvent.click(screen.getByTitle("Settings"));
        const dialog = within(await screen.findByRole("dialog"));
        fireEvent.change(dialog.getByLabelText("Console log limit (rows)"), {
          target: { value: "250" },
        });
        settings = {
          ...settings,
          analyticsRowLimit: 75,
          updatedAt: "2026-07-20T16:05:00.000Z",
        };
        await act(async () => {
          subscription("telemetrySettingsChanged").next({
            data: {
              telemetrySettingsChanged: { updatedAt: settings.updatedAt },
            },
          });
        });
        expect(await dialog.findByDisplayValue("75")).toBeTruthy();
        expect(dialog.getByDisplayValue("250")).toBeTruthy();
        fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
        fireEvent.click(screen.getByTitle("Settings"));
        expect(await screen.findByDisplayValue("75")).toBeTruthy();
        expect(screen.queryByDisplayValue("250")).toBeNull();
      });

      test("preserves independent limits on collection toggles and clears only the edited field", async () => {
        settings = { ...settings, consoleRowLimit: 25, analyticsRowLimit: 50 };
        render(<TelemetryPage view="CONSOLE" />);
        fireEvent.click(
          await screen.findByRole("button", { name: "Console on" }),
        );
        await screen.findByRole("button", { name: "Console off" });
        expect(request).toHaveBeenCalledWith(
          expect.stringContaining("consoleRowLimit analyticsRowLimit"),
          {
            input: {
              consoleCollectionEnabled: false,
              analyticsCollectionEnabled: true,
            },
            origin: window.location.origin,
          },
        );
        fireEvent.click(screen.getByTitle("Settings"));
        const dialog = within(await screen.findByRole("dialog"));
        fireEvent.change(dialog.getByDisplayValue("25"), {
          target: { value: "" },
        });
        fireEvent.click(dialog.getByRole("button", { name: "Save settings" }));
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        expect(request).toHaveBeenCalledWith(
          expect.stringContaining("saveTelemetrySettings"),
          { input: { consoleRowLimit: null }, origin: window.location.origin },
        );
        expect(settings.analyticsRowLimit).toBe(50);
      });

      test("confirms lower limits, retains failed edits, and saves increases without confirmation", async () => {
        settings = { ...settings, analyticsRowLimit: 200 };
        render(<TelemetryPage view="ANALYTICS" />);
        await screen.findByText("1 of 1");
        fireEvent.click(screen.getByTitle("Settings"));
        const dialog = within(await screen.findByRole("dialog"));
        const input = dialog.getByDisplayValue("200");
        const save = dialog.getByRole("button", { name: "Save settings" });
        fireEvent.change(input, { target: { value: "100" } });
        fireEvent.click(save);
        request.mockRejectedValueOnce(new Error("Network error"));
        fireEvent.click(
          await screen.findByRole("button", { name: "Apply limits" }),
        );
        expect(
          await dialog.findByText(/Couldn’t save the settings/),
        ).toBeTruthy();
        expect(dialog.getByDisplayValue("100")).toBe(input);
        fireEvent.change(input, { target: { value: "400" } });
        fireEvent.click(save);
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        expect(settings.analyticsRowLimit).toBe(400);
        expect(request).toHaveBeenCalledWith(
          expect.stringContaining("saveTelemetrySettings"),
          {
            input: { analyticsRowLimit: 400, preventRowLimitReduction: true },
            origin: window.location.origin,
          },
        );
      });

      test("guards a mixed increase and clear, then confirms a retry against the latest limits", async () => {
        settings = { ...settings, consoleRowLimit: 10, analyticsRowLimit: 50 };
        render(<TelemetryPage view="UNIFIED" />);
        await screen.findByText("1 of 1");
        fireEvent.click(screen.getByTitle("Settings"));
        const dialog = within(await screen.findByRole("dialog"));
        const save = dialog.getByRole("button", { name: "Save settings" });
        fireEvent.change(dialog.getByDisplayValue("10"), {
          target: { value: "20" },
        });
        fireEvent.change(dialog.getByDisplayValue("50"), {
          target: { value: "" },
        });

        settings = {
          ...settings,
          consoleRowLimit: 30,
          updatedAt: "2026-07-20T16:10:00.000Z",
        };
        request.mockRejectedValueOnce(
          new Error("Row limit was raised elsewhere"),
        );
        fireEvent.click(save);
        expect(
          await dialog.findByText(/Couldn’t save the settings/),
        ).toBeTruthy();
        expect(request).toHaveBeenCalledWith(
          expect.stringContaining("saveTelemetrySettings"),
          {
            input: {
              consoleRowLimit: 20,
              analyticsRowLimit: null,
              preventRowLimitReduction: true,
            },
            origin: window.location.origin,
          },
        );
        await waitFor(() => expect(save.hasAttribute("disabled")).toBe(false));
        expect(dialog.getByDisplayValue("20")).toBeTruthy();
        expect(dialog.getByDisplayValue("")).toBeTruthy();
        fireEvent.click(save);
        const confirmation = await screen.findByRole("alertdialog");
        expect(settings.consoleRowLimit).toBe(30);
        fireEvent.click(
          within(confirmation).getByRole("button", { name: "Apply limits" }),
        );
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        expect(request).toHaveBeenCalledWith(
          expect.stringContaining("saveTelemetrySettings"),
          {
            input: { consoleRowLimit: 20, analyticsRowLimit: null },
            origin: window.location.origin,
          },
        );
      });

      test("shows one Server URLs settings link for both ingestion endpoints", async () => {
        render(<TelemetryPage view="CONSOLE" />);
        await screen.findByText("Checkout completed");
        fireEvent.click(screen.getByTitle("Settings"));

        const dialog = within(
          await screen.findByRole("dialog", { name: "Observability settings" }),
        );
        expect(
          dialog.getAllByRole("link", {
            name: "Manage server URLs in Settings",
          }),
        ).toHaveLength(1);
        expect(
          dialog.getAllByText(/\/api\/telemetry\/console-logs$/).length,
        ).toBeGreaterThan(0);
        expect(
          dialog.getAllByText(/\/api\/telemetry\/analytics-events$/).length,
        ).toBeGreaterThan(0);
      });

      test("keeps query-wide selection when one loaded row is excluded", async () => {
        render(<TelemetryPage view="CONSOLE" />);
        await screen.findByText("Checkout completed");
        fireEvent.click(screen.getByRole("button", { name: "Edit" }));
        fireEvent.click(
          screen.getByRole("checkbox", { name: "Select all matching rows" }),
        );
        fireEvent.click(screen.getByRole("checkbox", { name: "Select row" }));

        expect(screen.getByText("All matching rows selected")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Clear selected" }));

        await waitFor(() =>
          expect(request).toHaveBeenCalledWith(
            expect.stringContaining("mutation ClearSelectedTelemetry"),
            {
              selection: expect.objectContaining({
                excludedIds: [log.id],
                includeSeparators: true,
                query: expect.objectContaining({ view: "CONSOLE" }),
              }),
            },
          ),
        );
      });

      test("shows and copies page-specific REST API documentation", async () => {
        render(<TelemetryPage view="CONSOLE" />);
        await screen.findByText("Checkout completed");

        fireEvent.click(screen.getByRole("button", { name: "API help" }));
        expect(
          await screen.findByRole("heading", { name: "Send console logs" }),
        ).toBeTruthy();
        expect(
          screen.getByText(
            /http:\/\/127\.0\.0\.1:3000\/api\/telemetry\/console-logs/,
          ),
        ).toBeTruthy();

        fireEvent.click(
          screen.getByRole("button", { name: "Copy Markdown docs" }),
        );
        expect(copyText).toHaveBeenCalledWith(
          expect.stringContaining("# Console logs API"),
        );
        expect(copyText).toHaveBeenCalledWith(
          expect.stringContaining('"attributes"'),
        );
        expect(
          telemetryApiDocumentation(
            "ANALYTICS",
            "http://127.0.0.1:3000",
            "https://events.example.com",
          ),
        ).toContain('"defaultParameters"');
      });

      test("opens the shadcn advanced-filter Sheet and column manager", async () => {
        render(<TelemetryPage view="CONSOLE" />);
        await screen.findByText("Checkout completed");

        fireEvent.click(screen.getByRole("button", { name: "Filters" }));
        expect(
          await screen.findByRole("heading", { name: "Advanced filters" }),
        ).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Close" }));

        fireEvent.click(screen.getByRole("button", { name: "Columns" }));
        expect((await screen.findByRole("dialog")).textContent).toContain(
          "Manage columns",
        );
      });

      test("shows export failures inline instead of rejecting the click handler", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
          Response.json(
            { error: { message: "PDF generation failed" } },
            { status: 500 },
          ),
        );
        render(<TelemetryPage view="CONSOLE" />);
        await screen.findByText("Checkout completed");

        fireEvent.click(screen.getByRole("button", { name: "Export" }));
        const dialog = await screen.findByRole("dialog");
        fireEvent.click(within(dialog).getByRole("button", { name: "Export" }));

        expect(
          await within(dialog).findByText("Export failed. Try again."),
        ).toBeTruthy();
      });
    }
  });
}

vi.mock("@/hooks/use-server-url-settings", () => ({
  useServerUrlSettings: () => ({
    settings: serverUrlFixture,
    loading: false,
    error: null,
    refresh: vi.fn(),
  }),
}));
