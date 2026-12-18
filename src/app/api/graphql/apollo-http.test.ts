// @vitest-environment node
import { ApolloServer, HeaderMap } from "@apollo/server";
import { describe, expect, it, vi } from "vitest";

import { createApolloHandler } from "./apollo-http";

const url = "https://example.test/api/graphql";
const query = "query Who { viewer }";

function createServer() {
  return new ApolloServer<{ user: string }>({
    typeDefs: "type Query { viewer: String! }",
    resolvers: {
      Query: {
        viewer: (_root, _args, context) => context.user,
      },
    },
  });
}

describe("Apollo HTTP adapter", () => {
  it("starts once and keeps concurrent GET and POST contexts separate", async () => {
    const server = createServer();
    const getServer = vi.fn(async () => server);
    const handle = createApolloHandler(getServer);
    try {
      const [get, post] = await Promise.all([
        handle(
          new Request(url + "?" + new URLSearchParams({ query }), {
            headers: { "apollo-require-preflight": "true" },
          }),
          { user: "alice" },
        ),
        handle(
          new Request(url, {
            method: "POST",
            headers: { "content-type": "application/json; charset=utf-8" },
            body: JSON.stringify({ query }),
          }),
          { user: "bob" },
        ),
      ]);
      expect(getServer).toHaveBeenCalledOnce();
      expect(get.status).toBe(200);
      expect(post.headers.get("content-type")).toContain("application/json");
      expect(await get.json()).toEqual({ data: { viewer: "alice" } });
      expect(await post.json()).toEqual({ data: { viewer: "bob" } });
    } finally {
      await server.stop();
    }
  });

  it.each([
    ["text/plain", 415],
    ["application/json", 400],
  ] as const)("rejects malformed POST with %s", async (mediaType, status) => {
    const getServer = vi.fn(async () => createServer());
    const handle = createApolloHandler(getServer);
    const response = await handle(
      new Request(url, {
        method: "POST",
        headers: { "content-type": mediaType },
        body: "{",
      }),
      { user: "alice" },
    );
    expect(response.status).toBe(status);
    expect(getServer).not.toHaveBeenCalled();
  });

  it("forwards cancellation and streams responses with Apollo's status and headers", async () => {
    const server = createServer();
    const request = new Request(url);
    const execute = vi
      .spyOn(server, "executeHTTPGraphQLRequest")
      .mockResolvedValue({
        status: 202,
        headers: new HeaderMap([["x-response", "incremental"]]),
        body: {
          kind: "chunked",
          asyncIterator: (async function* () {
            yield "one";
            yield "two";
          })(),
        },
      });
    try {
      const handle = createApolloHandler(async () => server);
      const response = await handle(request, { user: "alice" });
      expect(execute.mock.calls[0][0].httpGraphQLRequest.signal).toBe(
        request.signal,
      );
      expect(response.status).toBe(202);
      expect(response.headers.get("x-response")).toBe("incremental");
      expect(await response.text()).toBe("onetwo");
    } finally {
      await server.stop();
    }
  });
});
