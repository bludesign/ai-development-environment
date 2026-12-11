import { describe, expect, test, vi } from "vitest";

import type { GraphQLContext } from "@/services/graphql-server/graphql-server.service";
import type { ToolsService } from "@/services/tools";

import { createToolsResolvers } from "./tools";

function context(
  agentId: string | null,
  principal?: GraphQLContext["principal"],
): GraphQLContext {
  return { agentId, principal } as GraphQLContext;
}

describe("tools resolvers", () => {
  test("rejects agent credentials for every preset transfer operation before calling services", () => {
    const resolvers = createToolsResolvers({} as ToolsService);
    const actor = context("agent-1");
    expect(() =>
      resolvers.Query.exportMcpToolCatalog({}, { format: "JSON" }, actor),
    ).toThrow("control-plane");
    expect(() =>
      resolvers.Query.exportMcpToolPresets({}, { ids: ["one"] }, actor),
    ).toThrow("control-plane");
    expect(() =>
      resolvers.Query.previewMcpToolPresetImport(
        {},
        { input: { document: "{}" } },
        actor,
      ),
    ).toThrow("control-plane");
    expect(() =>
      resolvers.Mutation.importMcpToolPresets(
        {},
        { input: { document: "{}" }, previewToken: "token" },
        actor,
      ),
    ).toThrow("control-plane");
  });
  test("forwards tool operations for control-plane callers", async () => {
    const service = {
      externalServers: vi.fn().mockResolvedValue([]),
      toolCallAudits: vi.fn().mockResolvedValue([]),
      clearToolCallAudits: vi.fn().mockResolvedValue({ count: 3 }),
      createExternalServer: vi.fn().mockResolvedValue({ id: "server-1" }),
      updateExternalServer: vi.fn().mockResolvedValue({ id: "server-1" }),
      deleteExternalServer: vi.fn().mockResolvedValue({ id: "server-1" }),
    } as unknown as ToolsService;
    const resolvers = createToolsResolvers(service);
    const input = {
      name: "Example",
      url: "https://example.com/mcp",
      transport: "STREAMABLE_HTTP" as const,
      toolNamePrefix: "example_",
      headers: [],
    };

    await resolvers.Query.externalMcpServers({}, {}, context(null));
    await resolvers.Query.toolCallAudits(
      {},
      { first: 25, toolName: "get_codebase", resultStatus: "SUCCEEDED" },
      context(null, {
        kind: "user",
        userId: "user-1",
        email: "user@example.com",
        sessionId: "session-1",
      }),
    );
    await resolvers.Mutation.clearToolCallAudits({}, {}, context(null));
    await resolvers.Mutation.createExternalMcpServer(
      {},
      { input },
      context(null),
    );
    await resolvers.Mutation.updateExternalMcpServer(
      {},
      { id: "server-1", input },
      context(null),
    );
    await resolvers.Mutation.deleteExternalMcpServer(
      {},
      { id: "server-1" },
      context(null),
    );

    expect(service.createExternalServer).toHaveBeenCalledWith(input);
    expect(service.toolCallAudits).toHaveBeenCalledWith({
      first: 25,
      toolName: "get_codebase",
      resultStatus: "SUCCEEDED",
      includeApiKeyNames: true,
    });
    expect(service.clearToolCallAudits).toHaveBeenCalledOnce();
    expect(service.updateExternalServer).toHaveBeenCalledWith(
      "server-1",
      input,
    );
    expect(service.deleteExternalServer).toHaveBeenCalledWith("server-1");
  });

  test("returns audits without resolving key names for API key credentials", async () => {
    const auditRows = [{ caller: "api-key:key-1@unknown", apiKeyName: null }];
    const toolCallAudits = vi.fn().mockResolvedValue(auditRows);
    const resolvers = createToolsResolvers({
      toolCallAudits,
    } as unknown as ToolsService);
    const actor = context(null, {
      kind: "apiKey",
      apiKeyId: "key-1",
      userId: "user-1",
      name: "CI",
    });

    await expect(resolvers.Query.toolCallAudits({}, {}, actor)).resolves.toBe(
      auditRows,
    );
    expect(toolCallAudits).toHaveBeenCalledWith(
      expect.objectContaining({ includeApiKeyNames: false }),
    );
  });

  test("rejects agent credentials", () => {
    const service = { externalServers: vi.fn() } as unknown as ToolsService;
    const resolvers = createToolsResolvers(service);

    expect(() =>
      resolvers.Query.externalMcpServers({}, {}, context("agent-1")),
    ).toThrow(/cannot perform control-plane operations/);
    expect(() =>
      resolvers.Query.toolCallAudits({}, {}, context("agent-1")),
    ).toThrow(/cannot perform control-plane operations/);
  });
});
