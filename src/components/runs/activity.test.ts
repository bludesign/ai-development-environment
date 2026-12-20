import { describe, expect, test } from "vitest";
import {
  Brain,
  CheckCircle2,
  Gauge,
  MessageSquare,
  Server,
  Shield,
  Terminal,
} from "lucide-react";

import {
  codexMethod,
  describeActivity,
  formatMethodTitle,
  groupActivity,
  itemGroupTitle,
} from "./activity";
import type { RunEventView } from "./types";

function event(overrides: Partial<RunEventView>): RunEventView {
  return {
    id: overrides.id ?? "event",
    runId: "run",
    attemptId: null,
    sequence: overrides.sequence ?? 0,
    type: overrides.type ?? "PROVIDER",
    summary: overrides.summary ?? "",
    detailMarkdown: overrides.detailMarkdown ?? null,
    raw: overrides.raw ?? null,
    createdAt: "2026-07-23T19:41:36.000Z",
    supersededAt: overrides.supersededAt ?? null,
  };
}

function codex(
  method: string,
  params: unknown,
  overrides: Partial<RunEventView> = {},
) {
  return event({
    type: method.toUpperCase().replaceAll("/", "_"),
    raw: { method, params },
    ...overrides,
  });
}

function moderation(
  id: string,
  flags: Record<string, boolean> = { A1: false, "V2+": false },
  blocked = false,
  turnId = "turn-1",
) {
  return codex(
    "turn/moderationMetadata",
    {
      threadId: "thread",
      turnId,
      metadata: {
        prompt: {
          omnimod: {
            protection_type: "omnimod",
            outputs: [
              { results: [{ category_flags: flags }], is_blocked: blocked },
            ],
          },
        },
        generation: {},
        tool_call: {},
        tool_response: {},
      },
    },
    { id },
  );
}

function opencode(
  type: string,
  properties: unknown,
  overrides: Partial<RunEventView> = {},
) {
  return event({
    type: type.toUpperCase().replaceAll(".", "_"),
    summary: type,
    raw: { id: `raw:${overrides.id ?? "event"}`, type, properties },
    ...overrides,
  });
}

function claude(
  type: string,
  raw: Record<string, unknown>,
  overrides: Partial<RunEventView> = {},
) {
  return event({
    type: type.toUpperCase(),
    raw: { type, session_id: "session", uuid: "uuid", ...raw },
    ...overrides,
  });
}

describe("formatMethodTitle", () => {
  test("splits camel case and delimiters into words", () => {
    expect(formatMethodTitle("mcpServer/startupStatus/updated")).toBe(
      "Mcp Server Startup Status Updated",
    );
    expect(formatMethodTitle("item/agentMessage/delta")).toBe(
      "Item Agent Message Delta",
    );
    expect(formatMethodTitle("thread/tokenUsage/updated")).toBe(
      "Thread Token Usage Updated",
    );
  });

  test("drops symbol-only segments", () => {
    expect(formatMethodTitle("$/serverDisconnected")).toBe(
      "Server Disconnected",
    );
  });
});

describe("codexMethod", () => {
  test("reads the JSON-RPC method from the raw envelope", () => {
    expect(codexMethod(codex("turn/started", {}))).toBe("turn/started");
    expect(
      codexMethod(event({ type: "SYSTEM", raw: { type: "system" } })),
    ).toBeNull();
  });
});

describe("describeActivity", () => {
  test("parses token usage into a line and detail rows", () => {
    const descriptor = describeActivity(
      codex("thread/tokenUsage/updated", {
        tokenUsage: {
          total: {
            totalTokens: 12907,
            inputTokens: 12774,
            cachedInputTokens: 0,
            outputTokens: 133,
            reasoningOutputTokens: 24,
          },
          modelContextWindow: 258400,
        },
      }),
      "en-US",
    );
    expect(descriptor.icon).toBe(Gauge);
    expect(descriptor.methodTitle).toBe("Thread Token Usage Updated");
    expect(descriptor.line).toContain("12,774");
    expect(descriptor.line).toContain("258.4K ctx");
    expect(descriptor.detailRows).toContainEqual({
      label: "Context window",
      value: "258,400",
    });
    expect(descriptor.detailRows).toContainEqual({
      label: "Reasoning",
      value: "24",
    });
  });

  test("parses a thread status change", () => {
    const descriptor = describeActivity(
      codex("thread/status/changed", { status: { type: "idle" } }),
    );
    expect(descriptor.line).toBe("Idle");
    expect(descriptor.detailRows).toContainEqual({
      label: "Status",
      value: "Idle",
    });
  });

  test("parses a completed turn with its duration", () => {
    const descriptor = describeActivity(
      codex("turn/completed", {
        turn: {
          id: "019f907f-677a-75d3",
          status: "completed",
          durationMs: 8206,
        },
      }),
    );
    expect(descriptor.line).toContain("Completed");
    expect(descriptor.line).toContain("8.2s");
    expect(descriptor.detailRows).toContainEqual({
      label: "Duration",
      value: "8.2s",
    });
  });

  test("summarizes thread settings", () => {
    const descriptor = describeActivity(
      codex("thread/settings/updated", {
        threadSettings: {
          model: "gpt-5.6-luna",
          effort: "low",
          approvalPolicy: "never",
          sandboxPolicy: { type: "readOnly", networkAccess: false },
          collaborationMode: { mode: "plan" },
        },
      }),
    );
    expect(descriptor.line).toBe("gpt-5.6-luna · low · plan");
    expect(descriptor.detailRows).toContainEqual({
      label: "Sandbox",
      value: "Read Only",
    });
    expect(descriptor.detailRows).toContainEqual({
      label: "Network access",
      value: "No",
    });
  });

  test("labels an MCP server startup status", () => {
    const descriptor = describeActivity(
      codex("mcpServer/startupStatus/updated", {
        name: "node_repl",
        status: "ready",
      }),
    );
    expect(descriptor.icon).toBe(Server);
    expect(descriptor.line).toBe("node_repl · Ready");
  });

  test("uses the item's text and icon for an agent message item", () => {
    const descriptor = describeActivity(
      codex("item/started", {
        item: {
          type: "agentMessage",
          id: "msg_1",
          text: "You chose: REST API.",
          phase: "final_answer",
        },
      }),
    );
    expect(descriptor.icon).toBe(MessageSquare);
    expect(descriptor.line).toBe("You chose: REST API.");
    expect(descriptor.detailRows).toContainEqual({
      label: "Phase",
      value: "final_answer",
    });
    expect(descriptor.detailRows).not.toContainEqual(
      expect.objectContaining({ label: "Id" }),
    );
  });

  test("summarizes completed file changes by path", () => {
    const descriptor = describeActivity(
      codex("item/completed", {
        item: {
          type: "fileChange",
          status: "completed",
          changes: [
            { path: "src/app.ts", kind: { type: "update" } },
            { path: "src/app.test.ts", kind: { type: "create" } },
          ],
        },
      }),
    );
    expect(descriptor.line).toBe("2 files changed");
    expect(descriptor.detailRows).toContainEqual({
      label: "src/app.test.ts",
      value: "Create",
    });
  });

  test("summarizes an aggregate Codex diff", () => {
    const descriptor = describeActivity(
      codex("turn/diff/updated", {
        turnId: "turn-1",
        diff: [
          "diff --git a/src/app.ts b/src/app.ts",
          "--- a/src/app.ts",
          "+++ b/src/app.ts",
          "@@ -1 +1,2 @@",
          "-old",
          "+new",
          "+extra",
        ].join("\n"),
      }),
    );
    expect(descriptor.line).toBe("1 file changed · +2 -1");
    expect(descriptor.detailRows).toContainEqual({
      label: "Files",
      value: "src/app.ts",
    });
  });

  test("uses the logical command action instead of its shell wrapper", () => {
    const descriptor = describeActivity(
      codex("item/completed", {
        item: {
          type: "commandExecution",
          command: '/bin/zsh -lc "git status"',
          commandActions: [{ type: "unknown", command: "git status" }],
          status: "completed",
          exitCode: 0,
        },
      }),
    );
    expect(descriptor.line).toBe("git status");
    expect(descriptor.detailRows).toEqual([
      { label: "Status", value: "Completed" },
      { label: "Exit code", value: "0" },
      { label: "Command", value: "git status" },
    ]);
  });

  test("falls back to the item type when it carries no text", () => {
    const descriptor = describeActivity(
      codex("item/started", {
        item: { type: "reasoning", id: "rs_1", summary: [], content: [] },
      }),
    );
    expect(descriptor.icon).toBe(Brain);
    expect(descriptor.line).toBe("Reasoning");
  });

  test("shows labeled fields for unknown methods without exposing the envelope", () => {
    const descriptor = describeActivity(
      codex("thread/custom/event", {
        threadId: "thread",
        status: "Ready",
        source: { retryCount: 0, active: false },
      }),
    );
    expect(descriptor.line).toBe("Status · Ready");
    expect(descriptor.detailRows).toEqual([
      { label: "Status", value: "Ready" },
      { label: "Source · Retry Count", value: "0" },
      { label: "Source · Active", value: "No" },
    ]);
    expect(
      describeActivity(codex("thread/custom/event", { threadId: "id" })).line,
    ).toBe("Thread Custom Event");
  });

  test("bounds unfamiliar arrays, objects and string previews", () => {
    const descriptor = describeActivity(
      opencode("session.custom", {
        key: "x".repeat(2_000),
        entries: Array(100).fill("large"),
        nested: { one: { two: { three: true } } },
        ...Object.fromEntries(
          Array.from({ length: 30 }, (_, index) => [`key${index}`, index]),
        ),
      }),
    );
    expect(descriptor.line).toHaveLength(180);
    expect(descriptor.detailRows).toHaveLength(12);
    expect(descriptor.detailRows[0]!.value).toHaveLength(1000);
    expect(descriptor.detailRows[1]!.value).toBe("100 items");
    expect(descriptor.detailRows[2]!.value).toBe("1 field");
  });

  test("parses command activity when its start is outside the loaded page", () => {
    const delta = '{"test":true}\nsecond line';
    const output = describeActivity(
      codex("item/commandExecution/outputDelta", { itemId: "id", delta }),
    );
    expect(output.icon).toBe(Terminal);
    expect(output.line).toBe("Command output");
    expect(output.detailRows).toEqual([{ label: "Output", value: delta }]);
    const terminal = (stdin: string | undefined) =>
      describeActivity(
        codex("item/commandExecution/terminalInteraction", {
          processId: "123",
          stdin,
        }),
      );
    expect(terminal("").line).toBe("Waiting for output · Process 123");
    expect(terminal(undefined).line).not.toContain("Waiting for output");
    for (const stdin of ["yes\n", "\n", " ", "\t"]) {
      const interaction = terminal(stdin);
      expect(interaction.line).toBe("Sent terminal input · Process 123");
      expect(interaction.detailRows).toContainEqual({
        label: "Input",
        value: stdin,
      });
    }
  });

  test("describes unread turns, read receipts and plan progress", () => {
    const readState = (firstUnread: unknown) =>
      describeActivity(
        codex("thread/readState/changed", {
          readState: { firstUnread, revision: "4" },
        }),
      );
    expect(readState({ type: "turn", turnId: "turn-abc" }).line).toBe(
      "Unread · Turn abc",
    );
    expect(readState(null).line).toBe("Read");
    const plan = describeActivity(
      codex("turn/plan/updated", {
        plan: [
          { step: "Inspect", status: "completed" },
          { step: "Verify", status: "inProgress" },
        ],
        explanation: "Testing the change",
      }),
    );
    expect(plan.line).toBe("1 of 2 steps completed · Verify");
    expect(plan.detailRows).toEqual([
      { label: "Explanation", value: "Testing the change" },
      { label: "Completed", value: "Inspect" },
      { label: "In Progress", value: "Verify" },
    ]);
  });

  test("keeps the agent's own events on their summary", () => {
    const descriptor = describeActivity(
      event({
        type: "ASSISTANT",
        summary: "Working on it",
        raw: { type: "assistant" },
      }),
    );
    expect(descriptor.methodTitle).toBeNull();
    expect(descriptor.line).toBe("Working on it");
  });

  test("parses a completed OpenCode tool part", () => {
    const descriptor = describeActivity(
      opencode("message.part.updated", {
        part: {
          id: "part_1",
          messageID: "message_1",
          type: "tool",
          tool: "bash",
          state: {
            status: "completed",
            title: "git status",
            input: { command: "git status" },
            output: "On branch feature/activity",
            metadata: { exit: 0 },
            time: { start: 1_000, end: 1_128 },
          },
        },
      }),
    );
    expect(descriptor.icon).toBe(Terminal);
    expect(descriptor.methodTitle).toBe("Bash Tool");
    expect(descriptor.line).toBe("git status · Completed · 128ms · exit 0");
    expect(descriptor.detailRows).toContainEqual({
      label: "Output",
      value: "On branch feature/activity",
    });
  });

  test("parses live OpenCode tool inputs without changing literal output", () => {
    const input = { command: "npm test", workdir: "/repo", timeout: 0 };
    const live = (type: string, data: unknown) =>
      describeActivity(
        event({ raw: { type, data }, summary: JSON.stringify(input) }),
      );
    for (const descriptor of [
      live("session.tool.input.ended", { text: JSON.stringify(input) }),
      live("session.tool.called", { input }),
    ]) {
      expect(descriptor.line).toBe("npm test");
      expect(descriptor.detailRows).toContainEqual({
        label: "Workdir",
        value: "/repo",
      });
      expect(descriptor.detailRows).toContainEqual({
        label: "Timeout",
        value: "0",
      });
    }
    expect(
      live("session.tool.input.ended", { text: '{"incomplete":' }).line,
    ).toBe("Tool input received");
    const output = '{"done":true}';
    const result = live("session.tool.success", {
      content: [{ type: "text", text: output }],
      metadata: { exit: 0 },
    });
    expect(result.line).toBe("Completed · exit 0");
    expect(result.detailRows).toContainEqual({
      label: "Output",
      value: output,
    });
    expect(
      live("session.tool.success", { content: [{ text: "Tests passed" }] })
        .line,
    ).toBe("Completed · Tests passed");
    expect(
      live("session.tool.failed", { error: { message: "Unavailable" } }).line,
    ).toBe("Failed · Unavailable");
  });

  test("parses model and token details from live OpenCode steps", () => {
    const live = (type: string, data: unknown) =>
      describeActivity(event({ raw: { type, data } }));
    expect(
      live("session.step.started", {
        agent: "build",
        model: { id: "model", providerID: "provider" },
      }).line,
    ).toBe("model · build");
    const usage = { tokens: { input: 12, output: 3 }, cost: 0.01 };
    expect(live("session.usage.updated", usage).line).toBe(
      "Usage · ↑12 · ↓3 · $0.01",
    );
    expect(live("session.step.ended", { ...usage, finish: "stop" }).line).toBe(
      "Stop · ↑12 · ↓3 · $0.01",
    );
    expect(live("session.execution.started", { sessionID: "id" }).line).toBe(
      "Session Execution Started",
    );
  });

  test("uses a file target and named arguments for OpenCode and Claude tools", () => {
    const input = { file_path: "src/index.ts", offset: 3 };
    const open = describeActivity(
      opencode("message.part.updated", {
        part: {
          type: "tool",
          tool: "read",
          state: { input, status: "completed" },
        },
      }),
    );
    const tool = describeActivity(
      claude("assistant", {
        message: { content: [{ type: "tool_use", name: "Read", input }] },
      }),
    );
    expect(open.line).toBe("src/index.ts · Completed");
    expect(tool.line).toBe("Read · src/index.ts");
    for (const descriptor of [open, tool]) {
      expect(descriptor.detailRows).toContainEqual({
        label: "File Path",
        value: "src/index.ts",
      });
      expect(descriptor.detailRows).toContainEqual({
        label: "Offset",
        value: "3",
      });
    }
  });

  test("leaves user-authored JSON messages and tool output intact", () => {
    const json = '{"command":"literal text"}';
    const message = describeActivity(
      claude("user", {
        message: { content: [{ type: "text", text: json }] },
      }),
    );
    expect(message.line).toBe(json);
    const result = describeActivity(
      claude("user", {
        message: { content: [{ type: "tool_result", content: json }] },
      }),
    );
    expect(result.line).toBe("Tool completed");
    expect(result.detailRows).toContainEqual({ label: "Output", value: json });
  });

  test("renders imported OpenCode text and reasoning snapshots directly", () => {
    for (const type of ["text", "reasoning"]) {
      const description = describeActivity(
        opencode("message.part.updated", {
          part: {
            id: "part",
            messageID: "message",
            type,
            text: "Stored message content",
          },
        }),
      );
      expect(description.line).toBe("Stored message content");
      expect(description.detailRows).toContainEqual({
        label: "Text",
        value: "Stored message content",
      });
    }
  });

  test("shows provider failure details on imported OpenCode messages", () => {
    const description = describeActivity(
      opencode("message.updated", {
        info: {
          role: "assistant",
          error: { type: "unknown", message: "Provider unavailable" },
        },
      }),
    );
    expect(description.line).toContain("Failed");
    expect(description.detailRows).toContainEqual({
      label: "Error",
      value: "Provider unavailable",
    });
  });

  test("summarizes OpenCode step usage and cost", () => {
    const descriptor = describeActivity(
      opencode("message.part.updated", {
        part: {
          id: "part_1",
          messageID: "message_1",
          type: "step-finish",
          reason: "tool-calls",
          tokens: { total: 10_019, input: 9_887, output: 111, reasoning: 21 },
          cost: 0.00142114,
        },
      }),
      "en-US",
    );
    expect(descriptor.methodTitle).toBe("Step Finished");
    expect(descriptor.line).toContain("↑9,887");
    expect(descriptor.line).toContain("$0.001421");
    expect(descriptor.detailRows).toContainEqual({
      label: "Reasoning tokens",
      value: "21",
    });
  });

  test("formats Claude initialization metadata", () => {
    const descriptor = describeActivity(
      claude("system", {
        subtype: "init",
        model: "claude-sonnet-5",
        claude_code_version: "2.1.216",
        permissionMode: "bypassPermissions",
        cwd: "/repo",
        tools: ["Bash", "Read"],
        agents: ["Explore", "Plan"],
        skills: ["verify"],
        plugins: [{ name: "review" }],
        mcp_servers: [{ name: "codegraph", status: "connected" }],
      }),
    );
    expect(descriptor.methodTitle).toBe("Claude Initialization");
    expect(descriptor.line).toContain("claude-sonnet-5");
    expect(descriptor.detailRows).toContainEqual({
      label: "MCP servers",
      value: "codegraph · Connected",
    });
  });

  test("formats a Claude result as execution metrics instead of repeated output", () => {
    const descriptor = describeActivity(
      claude("result", {
        subtype: "success",
        is_error: false,
        duration_ms: 16_137,
        duration_api_ms: 13_518,
        ttft_ms: 1_818,
        num_turns: 3,
        total_cost_usd: 0.0749253,
        stop_reason: "end_turn",
        usage: {
          input_tokens: 6,
          output_tokens: 1_118,
          cache_read_input_tokens: 50_051,
        },
      }),
      "en-US",
    );
    expect(descriptor.icon).toBe(CheckCircle2);
    expect(descriptor.methodTitle).toBe("Result");
    expect(descriptor.line).toBe("Success · 16.1s · 3 turns · $0.07");
    expect(descriptor.detailRows).toContainEqual({
      label: "Cache read tokens",
      value: "50,051",
    });
  });
});

describe("Codex moderation", () => {
  test("reports only populated scopes, preserving the provider and category identifiers", () => {
    const result = describeActivity(moderation("a"));
    expect(result.icon).toBe(Shield);
    expect(result.methodTitle).toBe("Moderation Check");
    expect(result.line).toBe(
      "Prompt · Not blocked · 0 of 2 categories flagged",
    );
    expect(result.detailRows).toEqual([
      { label: "Scope", value: "Prompt" },
      { label: "Protection provider", value: "omnimod" },
      { label: "Blocking status", value: "Not blocked" },
      { label: "Flagged categories", value: "None" },
      { label: "Checked categories", value: "A1, V2+" },
    ]);
    expect(
      describeActivity(moderation("b", { A1: true, A2: false })).line,
    ).toBe("Prompt · Not blocked · 1 of 2 categories flagged");
  });

  test("prioritizes blocked outputs, counts unique category flags and separates scopes", () => {
    const descriptor = describeActivity(
      codex("turn/moderationMetadata", {
        metadata: {
          prompt: { omnimod: { outputs: [{ is_blocked: false }] } },
          tool_response: {
            custom: {
              protection_type: "provider",
              outputs: [
                {
                  is_blocked: false,
                  results: [{ category_flags: { A1: false, A2: true } }],
                },
                {
                  is_blocked: true,
                  results: [{ category_flags: { A1: true, A2: false } }],
                },
              ],
            },
          },
        },
      }),
    );
    expect(descriptor.line).toBe(
      "Tool Response · Blocked · 2 of 2 categories flagged • Prompt · Not blocked",
    );
    expect(descriptor.detailRows).toContainEqual({
      label: "Protection provider",
      value: "provider",
    });
    expect(descriptor.detailRows).toContainEqual({
      label: "Flagged categories",
      value: "A1, A2",
    });
  });

  test("never infers a block decision from absent or malformed data", () => {
    for (const metadata of [
      null,
      {},
      { prompt: [] },
      { generation: { check: { outputs: [null, { is_blocked: "false" }] } } },
    ]) {
      const result = describeActivity(
        codex("turn/moderationMetadata", { metadata }),
      );
      expect(result.line).toBe("Moderation metadata received");
      expect(result.detailRows).toContainEqual({
        label: "Blocking status",
        value: "Unknown",
      });
    }
    const partial = describeActivity(
      codex("turn/moderationMetadata", {
        metadata: {
          commentary: {
            provider: {
              outputs: [
                {
                  results: [
                    { category_flags: { A1: true, A2: null, A3: false } },
                  ],
                },
              ],
            },
          },
        },
      }),
    );
    expect(partial.line).toBe("Commentary · 1 of 2 categories flagged");
    expect(partial.detailRows).toContainEqual({
      label: "Blocking status",
      value: "Unknown",
    });
  });

  test("folds matching checks across commands, keeping changes and turns in order", () => {
    const command = codex(
      "item/completed",
      { item: { type: "commandExecution", command: "pwd" } },
      { id: "cmd" },
    );
    const nodes = groupActivity([
      moderation("a"),
      command,
      moderation("b", { "V2+": false, A1: false }),
      moderation("c", { A1: true, A2: false }),
      moderation("d", { A1: false, A2: true }),
      moderation("e", { A1: false, A2: true }, true),
      moderation("f"),
      moderation("g", undefined, false, "turn-2"),
    ]);
    expect(
      nodes.map((node) =>
        node.kind === "group" ? node.children.map((e) => e.id) : node.event.id,
      ),
    ).toEqual([["a", "b"], "cmd", ["c"], ["d"], ["e"], ["f"], ["g"]]);
    expect(nodes[0]).toMatchObject({
      detailMode: "repeated",
      head: { id: "a" },
    });
  });

  test("keeps unknown outcomes and unidentified turns separate", () => {
    const unknown = codex(
      "turn/moderationMetadata",
      { turnId: "turn-1" },
      { id: "unknown" },
    );
    expect(
      groupActivity([
        moderation("a"),
        unknown,
        moderation("b"),
        moderation("c", undefined, false, ""),
        moderation("d", undefined, false, ""),
      ]),
    ).toHaveLength(5);
  });
});

describe("groupActivity", () => {
  test("folds an item lifecycle into a single group with children", () => {
    const nodes = groupActivity([
      codex(
        "item/started",
        { item: { type: "agentMessage", id: "msg_1", text: "" } },
        { id: "a", sequence: 1 },
      ),
      codex(
        "item/agentMessage/delta",
        { itemId: "msg_1", delta: "You" },
        { id: "b", sequence: 2 },
      ),
      codex(
        "item/agentMessage/delta",
        { itemId: "msg_1", delta: " chose" },
        { id: "c", sequence: 3 },
      ),
      codex(
        "item/completed",
        {
          item: {
            type: "agentMessage",
            id: "msg_1",
            text: "You chose: REST API.",
          },
        },
        { id: "d", sequence: 4 },
      ),
    ]);
    expect(nodes).toHaveLength(1);
    const group = nodes[0]!;
    expect(group.kind).toBe("group");
    if (group.kind !== "group") return;
    expect(group.children).toHaveLength(4);
    expect(group.detailMode).toBe("representative");
    expect(group.representative.id).toBe("d");
    expect(itemGroupTitle(group.representative)).toBe("Agent Message");
    expect(describeActivity(group.representative).line).toBe(
      "You chose: REST API.",
    );
  });

  test("leaves other events as single rows and closes groups on completion", () => {
    const nodes = groupActivity([
      codex(
        "turn/started",
        { turn: { id: "t1", status: "inProgress" } },
        { id: "t", sequence: 1 },
      ),
      codex(
        "item/started",
        { item: { type: "reasoning", id: "rs_1" } },
        { id: "a", sequence: 2 },
      ),
      codex(
        "item/completed",
        { item: { type: "reasoning", id: "rs_1" } },
        { id: "b", sequence: 3 },
      ),
      codex(
        "item/completed",
        { item: { type: "reasoning", id: "orphan" } },
        { id: "c", sequence: 4 },
      ),
    ]);
    expect(nodes.map((node) => node.kind)).toEqual(["single", "single"]);
  });

  test("drops empty reasoning and redundant cumulative snapshots", () => {
    const diff = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n";
    const nodes = groupActivity([
      codex(
        "item/started",
        { item: { type: "reasoning", id: "rs_1", summary: [], content: [] } },
        { id: "reason-start", sequence: 1 },
      ),
      codex(
        "item/completed",
        { item: { type: "reasoning", id: "rs_1", summary: [], content: [] } },
        { id: "reason-end", sequence: 2 },
      ),
      codex(
        "thread/tokenUsage/updated",
        { turnId: "turn-1", tokenUsage: { total: { totalTokens: 10 } } },
        { id: "usage-1", sequence: 3 },
      ),
      codex(
        "thread/tokenUsage/updated",
        { turnId: "turn-1", tokenUsage: { total: { totalTokens: 20 } } },
        { id: "usage-2", sequence: 4 },
      ),
      codex(
        "turn/diff/updated",
        { turnId: "turn-1", diff },
        { id: "diff-1", sequence: 5 },
      ),
      codex(
        "turn/diff/updated",
        { turnId: "turn-1", diff },
        { id: "diff-2", sequence: 6 },
      ),
    ]);
    expect(nodes).toHaveLength(2);
    expect(nodes.map((node) => node.key)).toEqual(["usage-2", "diff-1"]);
  });

  test("labels phased Codex messages by their role in the turn", () => {
    expect(
      itemGroupTitle(
        codex("item/completed", {
          item: {
            type: "agentMessage",
            id: "msg-1",
            text: "Working",
            phase: "commentary",
          },
        }),
      ),
    ).toBe("Commentary");
    expect(
      itemGroupTitle(
        codex("item/completed", {
          item: {
            type: "agentMessage",
            id: "msg-2",
            text: "Done",
            phase: "final_answer",
          },
        }),
      ),
    ).toBe("Final Answer");
  });

  test("combines OpenCode deltas by part id into one rendered result", () => {
    const nodes = groupActivity([
      opencode(
        "message.part.delta",
        {
          messageID: "message_1",
          partID: "part_1",
          field: "text",
          delta: "The user",
        },
        { id: "a", sequence: 1 },
      ),
      opencode(
        "message.part.delta",
        {
          messageID: "message_1",
          partID: "part_1",
          field: "text",
          delta: " wants a commit.",
        },
        { id: "b", sequence: 2 },
      ),
      opencode(
        "message.updated",
        { info: { id: "message_1", role: "assistant", finish: "tool-calls" } },
        { id: "c", sequence: 3 },
      ),
    ]);
    expect(nodes).toHaveLength(2);
    const group = nodes[0]!;
    expect(group.kind).toBe("group");
    if (group.kind !== "group") return;
    expect(group.detailMode).toBe("representative");
    expect(group.children).toHaveLength(2);
    expect(group.representative.type).toBe("REASONING");
    expect(group.representative.summary).toBe("The user wants a commit.");
    expect(group.representative.raw).toHaveLength(2);
  });

  test("uses the last of multiple OpenCode text parts as the assistant message", () => {
    const nodes = groupActivity([
      opencode(
        "message.part.delta",
        { messageID: "message_1", partID: "reasoning", delta: "Done." },
        { id: "a", sequence: 1 },
      ),
      opencode(
        "message.part.delta",
        { messageID: "message_1", partID: "answer", delta: "Committed " },
        { id: "b", sequence: 2 },
      ),
      opencode(
        "message.part.delta",
        { messageID: "message_1", partID: "answer", delta: "successfully." },
        { id: "c", sequence: 3 },
      ),
    ]);
    expect(nodes).toHaveLength(2);
    const answer = nodes[1]!;
    expect(answer.kind).toBe("group");
    if (answer.kind !== "group") return;
    expect(answer.representative.type).toBe("ASSISTANT_MESSAGE");
    expect(itemGroupTitle(answer.representative)).toBe("Assistant Message");
    expect(answer.representative.summary).toBe("Committed successfully.");
  });

  test("folds OpenCode tool updates into their completed state", () => {
    const nodes = groupActivity([
      opencode(
        "message.part.updated",
        {
          part: {
            id: "part_1",
            messageID: "message_1",
            type: "tool",
            tool: "bash",
            state: { status: "pending", input: {} },
          },
        },
        { id: "a", sequence: 1 },
      ),
      opencode(
        "message.part.updated",
        {
          part: {
            id: "part_1",
            messageID: "message_1",
            type: "tool",
            tool: "bash",
            state: {
              status: "completed",
              title: "git status",
              input: { command: "git status" },
              output: "clean",
            },
          },
        },
        { id: "b", sequence: 2 },
      ),
    ]);
    expect(nodes).toHaveLength(1);
    const group = nodes[0]!;
    expect(group.kind).toBe("group");
    if (group.kind !== "group") return;
    expect(group.detailMode).toBe("representative");
    expect(group.representative.id).toBe("b");
    expect(describeActivity(group.representative).line).toContain("Completed");
  });
});
