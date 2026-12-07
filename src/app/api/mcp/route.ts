import {
  createMcpHandler,
  readRequestBody,
} from "@modelcontextprotocol/server";
import { mcpRequestScopeError } from "@/services/tools/mcp-oauth-dispatch";

import { getServerServices } from "@/services/server-services";
import {
  authorizeMcpPresetRequest,
  authorizeRunMcpRequest,
  authorizeToolRequest,
  createBuiltInMcpServer,
  createScopedMcpServer,
} from "@/services/tools";
import type { ToolInvocationContext, McpToolSnapshot } from "@/services/tools";

export const runtime = "nodejs";
// The Xcode source tools can wait up to 320 seconds for the agent result.
export const maxDuration = 360;

async function handle(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const presetValues = url.searchParams.getAll("preset");
  const runValues = url.searchParams.getAll("run");
  if (
    presetValues.length > 1 ||
    runValues.length > 1 ||
    (presetValues.length && runValues.length)
  ) {
    return Response.json(
      { error: { code: "INVALID_MCP_SCOPE", message: "Choose one MCP scope" } },
      { status: 400 },
    );
  }

  const services = getServerServices();
  const tools = services.toolsService;
  let context: ToolInvocationContext;
  let runRepositoryId: string | null | undefined;
  let toolSnapshot: McpToolSnapshot | undefined;
  if (runValues.length) {
    const runId = runValues[0]!.trim();
    if (!runId) {
      return Response.json(
        { error: { code: "INVALID_MCP_SCOPE", message: "Run id is required" } },
        { status: 400 },
      );
    }
    const authorization = await authorizeRunMcpRequest(
      request,
      services.agentControlService,
    );
    if ("response" in authorization) return authorization.response;
    const snapshot = await tools.mcpRunToolNames(runId, authorization.agentId);
    if (snapshot.status === "NOT_FOUND") {
      return Response.json(
        { error: { code: "RUN_NOT_FOUND", message: "Run not found" } },
        { status: 404 },
      );
    }
    if (snapshot.status === "FORBIDDEN") {
      return Response.json(
        {
          error: {
            code: "RUN_MCP_FORBIDDEN",
            message: "Run belongs to another agent",
          },
        },
        { status: 403 },
      );
    }
    context = {
      ...authorization.context,
      runId,
      runAgentId: authorization.agentId,
      workflowRunId: snapshot.workflowRunId,
      mcpAllowedToolNames: new Set(snapshot.toolNames),
    };
    toolSnapshot = snapshot.snapshot;
    runRepositoryId = snapshot.repositoryId;
  } else if (presetValues.length) {
    const presetId = presetValues[0]!.trim();
    if (!presetId) {
      return Response.json(
        {
          error: {
            code: "INVALID_MCP_SCOPE",
            message: "Preset id is required",
          },
        },
        { status: 400 },
      );
    }
    const authorization = await authorizeMcpPresetRequest(request);
    if ("response" in authorization) return authorization.response;
    let snapshot: McpToolSnapshot | null;
    try {
      snapshot = await tools.mcpPresetSnapshot(presetId);
    } catch {
      return Response.json(
        {
          error: {
            code: "MCP_PRESET_UNAVAILABLE",
            message:
              "Selected external tools could not be verified. Reconnect the server or update the preset.",
          },
        },
        { status: 503 },
      );
    }
    if (!snapshot) {
      return Response.json(
        {
          error: {
            code: "MCP_PRESET_NOT_FOUND",
            message: "MCP tool preset not found",
          },
        },
        { status: 404 },
      );
    }
    context = {
      ...authorization.context,
      mcpAllowedToolNames: new Set(snapshot.tools.map(({ name }) => name)),
    };
    toolSnapshot = snapshot;
  } else {
    const authorization = await authorizeToolRequest(request, "MCP");
    if ("response" in authorization) return authorization.response;
    context = authorization.context;
  }
  try {
    if (context.oauthPrincipal && request.method === "POST") {
      const body = await readRequestBody(request.clone());
      if (body.tooLarge)
        return new Response("Request body too large", { status: 413 });
      let parsed: unknown;
      try {
        parsed = JSON.parse(body.text);
      } catch {
        /* SDK returns its protocol parse error. */
      }
      const denied = mcpRequestScopeError(
        parsed,
        context,
        toolSnapshot,
        toolSnapshot
          ? undefined
          : new Set(tools.builtInTools.definitions().map((tool) => tool.name)),
      );
      if (denied) {
        denied.headers.set("x-request-id", context.correlationId);
        return denied;
      }
    }
    // Only a validated API-key request uses the tunnel's authentication. Other
    // connections retain their existing OAuth discovery and consent metadata.
    const authentication =
      context.authentication === "apiKey" ? "noauth" : "oauth2";
    const handler = createMcpHandler(
      () =>
        toolSnapshot
          ? createScopedMcpServer(
              toolSnapshot,
              (entry, args, signal) =>
                tools.callSnapshotTool(
                  entry,
                  args,
                  context,
                  runRepositoryId,
                  AbortSignal.any([signal, request.signal]),
                ),
              authentication,
            )
          : createBuiltInMcpServer(
              tools.builtInTools,
              (name, input) =>
                runRepositoryId === undefined
                  ? tools.callBuiltInTool(name, input, context)
                  : tools.callRunBuiltInTool(
                      name,
                      input,
                      runRepositoryId,
                      context,
                    ),
              context.mcpAllowedToolNames,
              authentication,
            ),
      { legacy: "stateless" },
    );
    const response = await handler.fetch(request);
    response.headers.set("x-request-id", context.correlationId);
    return response;
  } catch (error) {
    console.error("MCP request failed:", error);
    return Response.json(
      {
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error" },
        id: null,
      },
      { status: 500 },
    );
  }
}

export const GET = handle;
export const POST = handle;
export const DELETE = handle;
