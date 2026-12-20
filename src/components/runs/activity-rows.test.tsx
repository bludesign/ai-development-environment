import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";

import { copyText } from "@/lib/browser-utils";
import { ActivityRows } from "./activity-rows";
import type { RunEventView } from "./types";

vi.mock("@/lib/browser-utils", async (original) => ({
  ...(await original<typeof import("@/lib/browser-utils")>()),
  copyText: vi.fn().mockResolvedValue(undefined),
}));

function renderRows(events: RunEventView[]) {
  return render(
    <table>
      <tbody>
        <ActivityRows events={events} />
      </tbody>
    </table>,
  );
}

function codexEvent(
  method: string,
  params: unknown,
  id: string,
  sequence = 0,
): RunEventView {
  return {
    id,
    runId: "run",
    attemptId: null,
    sequence,
    type: method.toUpperCase().replaceAll("/", "_"),
    summary: method,
    detailMarkdown: null,
    raw: { method, params },
    createdAt: "2026-07-23T19:41:36.000Z",
    supersededAt: null,
  };
}

function opencodeEvent(
  type: string,
  properties: unknown,
  id: string,
  sequence = 0,
): RunEventView {
  return {
    id,
    runId: "run",
    attemptId: null,
    sequence,
    type: type.toUpperCase().replaceAll(".", "_"),
    summary: type,
    detailMarkdown: null,
    raw: { id: `raw:${id}`, type, properties },
    createdAt: "2026-07-23T19:41:36.000Z",
    supersededAt: null,
  };
}

function claudeEvent(
  type: string,
  raw: Record<string, unknown>,
  id: string,
): RunEventView {
  return {
    id,
    runId: "run",
    attemptId: null,
    sequence: 0,
    type: type.toUpperCase(),
    summary: type,
    detailMarkdown: null,
    raw: { type, session_id: "session", uuid: id, ...raw },
    createdAt: "2026-07-23T19:41:36.000Z",
    supersededAt: null,
  };
}

afterEach(() => cleanup());

describe("ActivityRows", () => {
  test("humanizes a Codex method badge and parses its summary line", () => {
    renderRows([
      codexEvent(
        "mcpServer/startupStatus/updated",
        { name: "node_repl", status: "ready" },
        "e1",
      ),
    ]);
    expect(screen.getByText("Mcp Server Startup Status Updated")).toBeDefined();
    expect(screen.getByText("node_repl · Ready")).toBeDefined();
  });

  test("shows context window and token counts for a token usage event", () => {
    renderRows([
      codexEvent(
        "thread/tokenUsage/updated",
        {
          tokenUsage: {
            total: {
              totalTokens: 12907,
              inputTokens: 12774,
              outputTokens: 133,
            },
            modelContextWindow: 258400,
          },
        },
        "u1",
      ),
    ]);
    expect(screen.getByText(/258\.4K ctx/)).toBeDefined();
    expect(screen.getByText(/12,774/)).toBeDefined();
  });

  test("folds an item lifecycle into one expandable logical result", () => {
    renderRows([
      codexEvent(
        "item/started",
        { item: { type: "agentMessage", id: "m", text: "" } },
        "a",
        1,
      ),
      codexEvent(
        "item/agentMessage/delta",
        { itemId: "m", delta: "You" },
        "b",
        2,
      ),
      codexEvent(
        "item/completed",
        {
          item: {
            type: "agentMessage",
            id: "m",
            text: "You chose: REST API.",
            phase: "final_answer",
          },
        },
        "d",
        3,
      ),
    ]);
    expect(screen.getByText("Final Answer")).toBeDefined();
    expect(screen.queryByText("Item Agent Message Delta")).toBeNull();
    fireEvent.click(screen.getByText("You chose: REST API."));
    expect(screen.queryByText("Item Agent Message Delta")).toBeNull();
    expect(screen.queryByText("Item Started")).toBeNull();
    expect(screen.queryByText("Item Completed")).toBeNull();
    expect(screen.getByText("final_answer")).toBeDefined();
  });

  test("renders unfamiliar fields first and keeps raw JSON behind the toggle", () => {
    renderRows([codexEvent("thread/custom/thing", { foo: "bar" }, "x")]);
    fireEvent.click(screen.getByText("Foo · bar"));
    expect(screen.getByText("Foo")).toBeDefined();
    expect(screen.getByText("bar")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Copy" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Raw" }));
    expect(screen.getByRole("button", { name: "Copy" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Rendered" })).toBeDefined();
  });

  test("renders one repeated moderation result and copies every unchanged payload", async () => {
    const prompt = {
      omnimod: {
        protection_type: "omnimod",
        outputs: [
          {
            is_blocked: false,
            results: [{ category_flags: { A1: false, "V2+": false } }],
          },
        ],
      },
    };
    const events = [{ prompt }, { prompt, commentary: {} }].map(
      (metadata, index) =>
        codexEvent(
          "turn/moderationMetadata",
          { threadId: "thread", turnId: "turn", metadata },
          String(index),
          index,
        ),
    );
    const { container } = renderRows(events);
    expect(screen.getAllByText("Moderation Check")).toHaveLength(1);
    expect(screen.getByText("×2")).toBeDefined();
    fireEvent.click(
      screen.getByText("Prompt · Not blocked · 0 of 2 categories flagged"),
    );
    expect(screen.getByText("omnimod")).toBeDefined();
    expect(screen.getByText("A1, V2+")).toBeDefined();
    expect(container.querySelector("pre")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Raw" }));
    const raw = JSON.stringify(
      events.map((event) => event.raw),
      null,
      2,
    );
    expect(container.querySelector("pre")?.textContent).toBe(raw);
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    expect(await screen.findByText("Copied")).toBeDefined();
    expect(copyText).toHaveBeenCalledWith(raw);
    fireEvent.click(screen.getByRole("button", { name: "Rendered" }));
    expect(screen.getByText("Blocking status")).toBeDefined();
    expect(container.querySelector("pre")).toBeNull();
  });

  test("shows the original command output once when stored Markdown is trimmed", () => {
    const delta = "  First line\nSecond line\n";
    const output = codexEvent(
      "item/commandExecution/outputDelta",
      { itemId: "cmd", delta },
      "delta",
    );
    renderRows([{ ...output, detailMarkdown: delta.trim() }]);
    fireEvent.click(
      screen.getByText("Command output · First line Second line"),
    );
    expect(screen.getByText("First line Second line").textContent).toBe(delta);
    expect(screen.getByRole("button", { name: "Raw" })).toBeDefined();
  });

  test.each([
    ["warning", { message: "Try again" }, "Message"],
    [
      "error",
      { error: { message: "Try again" }, willRetry: true },
      "Error · Message",
    ],
  ] as const)(
    "shows the %s message once in expanded details",
    (method, params, label) => {
      const event = codexEvent(method, params, "notice");
      renderRows([{ ...event, detailMarkdown: "Try again" }]);
      fireEvent.click(screen.getByText(`${label} · Try again`));
      expect(screen.getByText(label)).toBeDefined();
      expect(screen.getByText("Try again")).toBeDefined();
    },
  );

  test("keeps message formatting when the same text is also a parsed field", () => {
    const text = "Read **this**";
    const event = codexEvent(
      "item/completed",
      { item: { type: "agentMessage", text } },
      "message",
    );
    renderRows([{ ...event, detailMarkdown: text }]);
    fireEvent.click(screen.getByText(text));
    expect(screen.getByText("this").tagName).toBe("STRONG");
    expect(screen.getAllByText(text)).toHaveLength(1);
  });

  test("offers a raw toggle when an event has parsed detail", () => {
    renderRows([
      codexEvent("thread/status/changed", { status: { type: "idle" } }, "s1"),
    ]);
    fireEvent.click(screen.getByText("Idle"));
    const toggle = screen.getByRole("button", { name: "Raw" });
    expect(toggle).toBeDefined();
    fireEvent.click(toggle);
    expect(screen.getByRole("button", { name: "Copy" })).toBeDefined();
  });

  test("shows OpenCode message deltas as one expandable rendered message", () => {
    renderRows([
      opencodeEvent(
        "message.part.delta",
        {
          messageID: "message",
          partID: "part",
          field: "text",
          delta: "The user",
        },
        "a",
        1,
      ),
      opencodeEvent(
        "message.part.delta",
        {
          messageID: "message",
          partID: "part",
          field: "text",
          delta: " wants a commit.",
        },
        "b",
        2,
      ),
      opencodeEvent(
        "message.updated",
        { info: { id: "message", role: "assistant", finish: "tool-calls" } },
        "c",
        3,
      ),
    ]);
    expect(screen.getByText("The user wants a commit.")).toBeDefined();
    expect(screen.getByText("Reasoning")).toBeDefined();
    expect(screen.queryByText("Message Text Delta")).toBeNull();
    fireEvent.click(screen.getByText("The user wants a commit."));
    expect(screen.getByRole("button", { name: "Raw" })).toBeDefined();
    expect(screen.queryByText("Message Text Delta")).toBeNull();
  });

  test("expands an OpenCode tool lifecycle into a structured result table", () => {
    renderRows([
      opencodeEvent(
        "message.part.updated",
        {
          part: {
            id: "part",
            messageID: "message",
            type: "tool",
            tool: "bash",
            state: { status: "pending", input: {} },
          },
        },
        "a",
        1,
      ),
      opencodeEvent(
        "message.part.updated",
        {
          part: {
            id: "part",
            messageID: "message",
            type: "tool",
            tool: "bash",
            state: {
              status: "completed",
              title: "git status",
              input: { command: "git status" },
              output: "On branch feature/activity",
              metadata: { exit: 0 },
            },
          },
        },
        "b",
        2,
      ),
    ]);
    fireEvent.click(screen.getByText(/git status · Completed/));
    expect(screen.getByText("Output")).toBeDefined();
    expect(screen.getByText("On branch feature/activity")).toBeDefined();
    expect(screen.getByRole("button", { name: "Raw" })).toBeDefined();
  });

  test("wraps expanded detail instead of widening the activity table", () => {
    const { container } = renderRows([
      codexEvent("thread/status/changed", { status: { type: "idle" } }, "s1"),
    ]);
    fireEvent.click(screen.getByText("Idle"));
    const detail = container.querySelector("td[colspan='4']");
    expect(detail).not.toBeNull();
    // `TableCell` defaults to `whitespace-nowrap`, which would push the whole
    // feed into a horizontal scroll once the panel holds long content.
    const classes = detail!.className.split(" ");
    expect(classes).toContain("whitespace-normal");
    expect(classes).not.toContain("whitespace-nowrap");
  });

  test("shows Claude result metrics in the row and expanded table", () => {
    renderRows([
      claudeEvent(
        "result",
        {
          subtype: "success",
          is_error: false,
          duration_ms: 16_137,
          duration_api_ms: 13_518,
          ttft_ms: 1_818,
          num_turns: 3,
          total_cost_usd: 0.0749253,
          usage: { input_tokens: 6, output_tokens: 1_118 },
        },
        "result",
      ),
    ]);
    fireEvent.click(screen.getByText("Success · 16.1s · 3 turns · $0.07"));
    expect(screen.getByText("API duration")).toBeDefined();
    expect(screen.getByText("13.5s")).toBeDefined();
    expect(screen.getByRole("button", { name: "Raw" })).toBeDefined();
  });
});
