import { createApolloHandler } from "./apollo-http";
import { NextRequest } from "next/server";

import { SharedGraphQLServerService } from "@/services/graphql-server/graphql-server.service";
import { isAnonymousAgentEnrollment } from "@/services/graphql-server/graphql-auth";
import {
  crossOriginError,
  PrincipalResolutionError,
  principalErrorResponse,
} from "@/services/auth";

export const runtime = "nodejs";
// Xcode source parsing can wait up to 320 seconds for the agent result.
export const maxDuration = 360;

const handleGraphQL = createApolloHandler(() =>
  SharedGraphQLServerService.getServer(),
);

async function handleRequest(request: NextRequest): Promise<Response> {
  // Apollo's own CSRF prevention already demands a preflight-inducing request, so
  // this is belt and braces — but the dashboard reaches GraphQL on the session
  // cookie alone, and that deserves the same stated rule as every other route
  // that does.
  const crossOrigin = crossOriginError(request);
  if (crossOrigin) return crossOrigin;
  try {
    const context = await SharedGraphQLServerService.createContext(
      request.headers,
    );
    if (context.principal?.kind === "anonymous") {
      let query: unknown;
      if (request.method === "POST") {
        const body = await request
          .clone()
          .json()
          .catch(() => null);
        if (body && !Array.isArray(body) && typeof body === "object") {
          query = (body as { query?: unknown }).query;
        }
      }
      if (!isAnonymousAgentEnrollment(query)) {
        return principalErrorResponse(
          new PrincipalResolutionError(
            "Authentication is required for this GraphQL operation.",
          ),
        );
      }
    }
    return await handleGraphQL(request, context);
  } catch (error) {
    if (error instanceof PrincipalResolutionError) {
      return principalErrorResponse(error);
    }
    console.error("GraphQL request error:", error);
    return new Response(
      JSON.stringify({ errors: [{ message: "Internal server error" }] }),
      { status: 500, headers: { "Content-Type": "application/json" } },
    );
  }
}

export async function GET(request: NextRequest): Promise<Response> {
  return handleRequest(request);
}

export async function POST(request: NextRequest): Promise<Response> {
  return handleRequest(request);
}
