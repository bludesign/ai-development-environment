import { serverUrlFixture } from "../../../test/fixtures/server-urls";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";

import { controlPlaneRequest } from "@/lib/control-plane-client";
import { copyText } from "@/lib/browser-utils";

import { ToolsPage } from "./tools-page";

vi.mock("@/lib/control-plane-client", () => ({
  controlPlaneRequest: vi.fn(),
}));
vi.mock("@/lib/browser-utils", () => ({
  copyText: vi.fn(),
}));

type CatalogFixtureGroup = {
  id: string;
  source: string;
  tools: Array<{ name: string; [key: string]: unknown }>;
  children?: CatalogFixtureGroup[];
  [key: string]: unknown;
};
function catalogResponse(
  input: RequestInfo | URL,
  body: { groups: CatalogFixtureGroup[] },
) {
  const params = new URL(String(input), "http://localhost").searchParams;
  const flatten = (groups: CatalogFixtureGroup[]): CatalogFixtureGroup[] =>
    groups.flatMap((group) => [group, ...flatten(group.children ?? [])]);
  if (params.has("name"))
    return Response.json({
      tool: flatten(body.groups)
        .find((group) => group.id === params.get("groupId"))
        ?.tools.find((tool) => tool.name === params.get("name")),
    });
  const summary = (group: CatalogFixtureGroup): unknown => ({
    ...group,
    tools: group.tools.map(
      ({ inputSchema: _input, outputSchema: _output, ...tool }) => tool,
    ),
    children: (group.children ?? []).map(summary),
  });
  return Response.json({
    groups: body.groups
      .filter((group) => group.source === params.get("source"))
      .map(summary),
  });
}

const requestMock = vi.mocked(controlPlaneRequest);
const copyTextMock = vi.mocked(copyText);

afterEach(() => {
  cleanup();
  requestMock.mockReset();
  copyTextMock.mockReset();
  vi.unstubAllGlobals();
});

describe("ToolsPage", () => {
  test("switches to a searchable tool call audit table", async () => {
    const workflowAudit = {
      id: "audit-1",
      correlationId: "correlation-1",
      caller: "runner-1",
      apiKeyName: null,
      source: "WORKFLOW",
      groupId: "builtin:codebases",
      toolName: "get_codebase",
      argumentsSha256:
        "807074c963aab9d3d09b49b6056652a6b05b1f1e88066dbac57e2a03658be3dc",
      resultStatus: "SUCCEEDED",
      durationMs: 42,
      startedAt: "2026-07-26T12:00:00.000Z",
      finishedAt: "2026-07-26T12:00:00.042Z",
    };
    const namedCaller = "api-key:key-2@192.0.2.10";
    const deletedCaller = "api-key:deleted-key@192.0.2.11";
    let cleared = false;
    requestMock.mockImplementation(async (query) => {
      if (query.includes("mutation ClearToolCallAudits")) {
        cleared = true;
        return { clearToolCallAudits: { count: 3 } } as never;
      }
      if (query.includes("query ToolCallAudits")) {
        return {
          toolCallAudits: cleared
            ? []
            : [
                workflowAudit,
                {
                  ...workflowAudit,
                  id: "audit-2",
                  correlationId: "correlation-2",
                  caller: namedCaller,
                  apiKeyName: "Release Automation",
                  source: "MCP",
                  toolName: "list_codebases",
                },
                {
                  ...workflowAudit,
                  id: "audit-3",
                  correlationId: "correlation-3",
                  caller: deletedCaller,
                  source: "MCP",
                  toolName: "create_codebase",
                },
              ],
        } as never;
      }
      return { externalMcpServers: [] } as never;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ groups: [] })),
    );

    render(<ToolsPage />);
    fireEvent.click(screen.getByRole("tab", { name: "Audit" }));

    const workflowRow = await screen.findByRole("row", {
      name: /get_codebase/,
    });
    expect(within(workflowRow).getByText("Succeeded")).toBeDefined();
    expect(within(workflowRow).getByText("Workflow")).toBeDefined();
    expect(within(workflowRow).getByText("42 ms")).toBeDefined();
    expect(within(workflowRow).getByText("runner-1")).toBeDefined();
    expect(screen.getByTitle("correlation-1")).toBeDefined();
    expect(screen.getByRole("cell", { name: "Release Automation" })).toBe(
      screen.getByTitle(namedCaller),
    );
    expect(screen.getByRole("cell", { name: deletedCaller })).toBeDefined();
    expect(requestMock).toHaveBeenCalledWith(
      expect.stringContaining("toolCallAudits(first: 200)"),
    );
    expect(requestMock).toHaveBeenCalledWith(
      expect.stringContaining("apiKeyName"),
    );

    const search = screen.getByRole("searchbox", {
      name: "Search tool call audit",
    });
    fireEvent.change(search, { target: { value: "release automation" } });
    expect(screen.getByText("Release Automation")).toBeDefined();
    expect(screen.queryByText("get_codebase")).toBeNull();
    expect(screen.queryByText(deletedCaller)).toBeNull();

    fireEvent.change(search, { target: { value: namedCaller } });
    expect(screen.getByText("Release Automation")).toBeDefined();

    fireEvent.change(search, { target: { value: "no-match" } });
    expect(screen.queryByText("get_codebase")).toBeNull();
    expect(
      screen.getByText("No audit records match the search."),
    ).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: "Clear audit" }));
    expect(
      await screen.findByText(
        "Delete all completed tool-call audit records? Calls currently running will be preserved.",
      ),
    ).toBeDefined();
    fireEvent.click(
      screen.getByRole("button", { name: "Delete audit records" }),
    );

    expect(
      await screen.findByText("No tool calls have been audited."),
    ).toBeDefined();
    expect(requestMock).toHaveBeenCalledWith(
      "mutation ClearToolCallAudits { clearToolCallAudits { count } }",
    );
  });

  test("searches, expands, runs a tool, and renders its response", async () => {
    requestMock.mockResolvedValue({ externalMcpServers: [] } as never);
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("/api/tools/catalog")) {
        return catalogResponse(input, {
          groups: [
            {
              id: "builtin:codebases",
              name: "Codebases",
              source: "BUILTIN",
              transport: null,
              url: null,
              error: null,
              tools: [
                {
                  name: "get_codebase",
                  title: "Get codebase",
                  description: "Get a codebase by path.",
                  inputSchema: {
                    type: "object",
                    properties: {
                      path: {
                        type: "string",
                        description: "Exact folder path",
                      },
                    },
                    required: ["path"],
                  },
                  outputSchema: null,
                },
              ],
            },
          ],
        });
      }
      return Response.json({
        result: {
          structuredContent: { codebase: { path: "/work/repo" } },
        },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<ToolsPage />);
    await screen.findByText("get_codebase");
    fireEvent.change(screen.getByRole("searchbox", { name: "Search tools" }), {
      target: { value: "missing-tool" },
    });
    expect(screen.queryByText("get_codebase")).toBeNull();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search tools" }), {
      target: { value: "codebase" },
    });

    const toolRow = await screen.findByRole("button", {
      name: "Expand get_codebase",
    });
    fireEvent.click(screen.getByText("Get a codebase by path."));
    expect(toolRow.getAttribute("aria-expanded")).toBe("true");
    fireEvent.keyDown(toolRow, { key: " " });
    expect(toolRow.getAttribute("aria-expanded")).toBe("false");
    fireEvent.keyDown(toolRow, { key: "Enter" });
    expect(toolRow.getAttribute("aria-expanded")).toBe("true");
    fireEvent.change(await screen.findByLabelText(/path/), {
      target: { value: "/work/repo" },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Run tool" }));

    expect(await screen.findByText(/\/work\/repo/)).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Copy response" }));
    await waitFor(() =>
      expect(copyTextMock).toHaveBeenCalledWith(
        JSON.stringify(
          {
            structuredContent: { codebase: { path: "/work/repo" } },
          },
          null,
          2,
        ),
      ),
    );
    expect(
      screen.getByRole("button", { name: "Response copied" }),
    ).toBeDefined();
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/tools/call",
        expect.objectContaining({
          method: "POST",
          headers: expect.objectContaining({
            "content-type": "application/json",
          }),
        }),
      );
    });
  });

  test("runs a tool with dynamic root arguments from a JSON object editor", async () => {
    requestMock.mockResolvedValue({ externalMcpServers: [] } as never);
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes("/api/tools/catalog")) {
          return catalogResponse(input, {
            groups: [
              {
                id: "external:dynamic",
                name: "Dynamic server",
                source: "EXTERNAL",
                transport: "STREAMABLE_HTTP",
                url: "https://example.com/mcp",
                error: null,
                tools: [
                  {
                    name: "dynamic_lookup",
                    title: "Dynamic lookup",
                    description: "Looks up dynamic fields.",
                    inputSchema: {
                      type: "object",
                      additionalProperties: { type: "string" },
                    },
                    outputSchema: null,
                  },
                ],
              },
            ],
          });
        }
        expect(JSON.parse(String(init?.body))).toMatchObject({
          groupId: "external:dynamic",
          name: "dynamic_lookup",
          arguments: { region: "us-east" },
        });
        expect(init?.headers).toEqual({
          "content-type": "application/json",
        });
        return Response.json({ result: { found: true } });
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<ToolsPage />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Expand dynamic_lookup" }),
    );
    const editor = await screen.findByLabelText("Arguments (JSON object)");
    expect((editor as HTMLTextAreaElement).value).toBe("{}");
    fireEvent.change(editor, {
      target: { value: '{"region":"us-east"}' },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Run tool" }));

    expect(await screen.findByText(/"found": true/)).toBeDefined();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/tools/call",
      expect.objectContaining({ method: "POST" }),
    );
  });

  test("requires explicit confirmation before a destructive tool call", async () => {
    requestMock.mockResolvedValue({ externalMcpServers: [] } as never);
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("/api/tools/catalog")) {
        return catalogResponse(input, {
          groups: [
            {
              id: "builtin:danger",
              name: "Danger",
              source: "BUILTIN",
              transport: null,
              url: null,
              error: null,
              children: [],
              tools: [
                {
                  name: "delete_everything",
                  title: "Delete everything",
                  description: "Deletes data.",
                  inputSchema: { type: "object", properties: {} },
                  outputSchema: null,
                  annotations: {
                    readOnlyHint: false,
                    destructiveHint: true,
                    idempotentHint: true,
                    openWorldHint: false,
                  },
                },
              ],
            },
          ],
        });
      }
      return Response.json({ result: { deleted: true } });
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<ToolsPage />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Expand delete_everything" }),
    );
    expect(screen.getByText("Destructive")).toBeDefined();
    fireEvent.click(await screen.findByRole("button", { name: "Run tool" }));
    expect(
      fetchMock.mock.calls.filter(([url]) => String(url) === "/api/tools/call"),
    ).toHaveLength(0);
    expect(await screen.findByText("Run a destructive tool?")).toBeDefined();
    fireEvent.click(
      screen.getByRole("button", { name: "Run destructive tool" }),
    );
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.filter(
          ([url]) => String(url) === "/api/tools/call",
        ),
      ).toHaveLength(1),
    );
  });

  test("shows command port conflict IDs for a manual retry in the runner", async () => {
    requestMock.mockResolvedValue({ externalMcpServers: [] } as never);
    const portConflict = {
      agentId: "agent-1",
      agentName: "Builder",
      port: 3000,
      runs: [
        { id: "run-1", displayNumber: 1, name: "Preview", status: "RUNNING" },
      ],
    };
    const portConflictResolution = {
      action: "CONTINUE",
      agentId: "agent-1",
      port: 3000,
      runIds: ["run-1"],
    };
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes("/api/tools/catalog")) {
          return catalogResponse(input, {
            groups: [
              {
                id: "builtin:commands",
                name: "Commands",
                source: "BUILTIN",
                tools: [
                  {
                    name: "start_command",
                    inputSchema: {
                      type: "object",
                      properties: {
                        portConflictResolution: {
                          anyOf: [{ type: "object" }, { type: "null" }],
                        },
                      },
                    },
                    annotations: {
                      readOnlyHint: false,
                      destructiveHint: false,
                      idempotentHint: true,
                      openWorldHint: false,
                    },
                  },
                ],
              },
            ],
          });
        }
        const { arguments: args } = JSON.parse(String(init?.body));
        if (args.portConflictResolution) {
          expect(args.portConflictResolution).toEqual(portConflictResolution);
          return Response.json({ result: { id: "new-run" } });
        }
        return Response.json(
          {
            error: {
              code: "COMMAND_PORT_CONFLICT",
              message: "Port 3000 on Builder is in use by #1 Preview",
              portConflict,
            },
          },
          { status: 409 },
        );
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<ToolsPage />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Expand start_command" }),
    );
    const run = async () => {
      fireEvent.click(await screen.findByRole("button", { name: "Run tool" }));
      const dialog = await screen.findByRole("alertdialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "Run tool" }));
    };
    await run();
    expect(await screen.findByText(/Port 3000 on Builder/)).toBeDefined();
    expect(screen.getByText(/"agentId": "agent-1"/)).toBeDefined();
    expect(screen.getByText(/"id": "run-1"/)).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Copy response" }));
    await waitFor(() =>
      expect(copyTextMock).toHaveBeenCalledWith(
        JSON.stringify(portConflict, null, 2),
      ),
    );

    fireEvent.change(screen.getByLabelText("portConflictResolution"), {
      target: { value: JSON.stringify(portConflictResolution) },
    });
    await run();
    expect(await screen.findByText(/"id": "new-run"/)).toBeDefined();
  });

  test("renders, searches, counts, and invokes nested built-in groups", async () => {
    requestMock.mockResolvedValue({ externalMcpServers: [] } as never);
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes("/api/tools/catalog")) {
          return catalogResponse(input, {
            groups: [
              {
                id: "builtin:debugging",
                name: "Debugging",
                source: "BUILTIN",
                transport: null,
                url: null,
                error: null,
                tools: [
                  {
                    name: "get_unified_events",
                    title: "Get unified events",
                    description: "Fetch unified events.",
                    inputSchema: { type: "object", properties: {} },
                    outputSchema: null,
                  },
                ],
                children: [
                  {
                    id: "builtin:debugging:console-logs",
                    name: "Console Logs",
                    source: "BUILTIN",
                    transport: null,
                    url: null,
                    error: null,
                    tools: [
                      {
                        name: "get_console_logs",
                        title: "Get console logs",
                        description: "Fetch console logs.",
                        inputSchema: { type: "object", properties: {} },
                        outputSchema: null,
                      },
                    ],
                    children: [],
                  },
                ],
              },
            ],
          });
        }
        expect(JSON.parse(String(init?.body))).toMatchObject({
          groupId: "builtin:debugging:console-logs",
          name: "get_console_logs",
          arguments: {},
        });
        return Response.json({ result: { items: [] } });
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<ToolsPage />);
    await screen.findByText("get_console_logs");
    expect(screen.getByText("get_unified_events")).toBeDefined();
    expect(screen.getByText("Debugging")).toBeDefined();
    expect(screen.getByText("Console Logs")).toBeDefined();
    expect(screen.getAllByText("2 tools")).toHaveLength(1);

    fireEvent.change(screen.getByRole("searchbox", { name: "Search tools" }), {
      target: { value: "console logs" },
    });
    expect(screen.queryByText("get_unified_events")).toBeNull();
    expect(screen.getByText("get_console_logs")).toBeDefined();

    fireEvent.click(
      screen.getByRole("button", { name: "Expand get_console_logs" }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Run tool" }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/tools/call",
        expect.objectContaining({ method: "POST" }),
      ),
    );
  });

  test("creates an external server with write-only headers", async () => {
    requestMock.mockImplementation(async (query, variables) => {
      if (query.includes("query ExternalMcpServers")) {
        return { externalMcpServers: [] } as never;
      }
      if (query.includes("CreateExternalMcpServer")) {
        expect(variables).toMatchObject({
          input: {
            name: "Example",
            url: "https://example.com/mcp",
            transport: "STREAMABLE_HTTP",
            headers: [
              {
                name: "Authorization",
                value: "Bearer secret",
              },
            ],
          },
        });
        return { createExternalMcpServer: { id: "server-1" } } as never;
      }
      throw new Error(`Unexpected operation: ${query}`);
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(Response.json({ groups: [] })),
    );

    render(<ToolsPage />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Add MCP server" }),
    );
    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Example" },
    });
    fireEvent.change(screen.getByLabelText("URL"), {
      target: { value: "https://example.com/mcp" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add header" }));
    fireEvent.change(screen.getByLabelText("Header name"), {
      target: { value: "Authorization" },
    });
    fireEvent.change(screen.getByLabelText("Header value"), {
      target: { value: "Bearer secret" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save server" }));

    await waitFor(() =>
      expect(requestMock).toHaveBeenCalledWith(
        expect.stringContaining("CreateExternalMcpServer"),
        expect.any(Object),
      ),
    );
    expect(screen.queryByDisplayValue("Bearer secret")).toBeNull();
  });

  test("shows the built-in MCP endpoint and copies its client configuration", async () => {
    requestMock.mockResolvedValue({ externalMcpServers: [] } as never);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(Response.json({ groups: [] })),
    );

    render(<ToolsPage />);

    const url = `${serverUrlFixture.effectiveLocalBaseUrl}/api/mcp`;
    expect((await screen.findAllByText(url)).length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole("button", { name: "Copy server URL" }));
    await waitFor(() => expect(copyTextMock).toHaveBeenCalledWith(url));
    expect(screen.getAllByRole("button", { name: "Copied" })).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Copy configuration" }));
    await waitFor(() =>
      expect(copyTextMock).toHaveBeenCalledWith(
        JSON.stringify(
          {
            mcpServers: {
              "ai-development-environment": {
                type: "http",
                url,
                headers: {
                  "X-API-Key": "<AIDE_API_KEY>",
                },
              },
            },
          },
          null,
          2,
        ),
      ),
    );
  });

  test("reports a failed clipboard write on the connect card", async () => {
    requestMock.mockResolvedValue({ externalMcpServers: [] } as never);
    copyTextMock.mockRejectedValue(new Error("denied"));
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(Response.json({ groups: [] })),
    );

    render(<ToolsPage />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Copy server URL" }),
    );

    expect(
      await screen.findByText("Could not copy to the clipboard."),
    ).toBeDefined();
  });
});

vi.mock("@/hooks/use-server-url-settings", () => ({
  useServerUrlSettings: () => ({
    settings: serverUrlFixture,
    loading: false,
    error: null,
    refresh: vi.fn(),
  }),
}));
