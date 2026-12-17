import { HeaderMap, type ApolloServer, type BaseContext } from "@apollo/server";

// Keep authentication in the route and pass its per-request context directly to Apollo.
export function createApolloHandler<C extends BaseContext>(
  getServer: () => Promise<ApolloServer<C>>,
) {
  let started: Promise<ApolloServer<C>> | undefined;

  return async (request: Request, context: C): Promise<Response> => {
    let body: unknown;
    if (request.method === "POST") {
      const mediaType = request.headers
        .get("content-type")
        ?.split(";")[0]
        .trim()
        .toLowerCase();
      if (mediaType !== "application/json") {
        return Response.json(
          { errors: [{ message: "Expected application/json" }] },
          { status: 415 },
        );
      }
      try {
        body = await request.json();
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        return Response.json(
          { errors: [{ message: "Invalid JSON" }] },
          { status: 400 },
        );
      }
    }

    started ??= getServer().then(async (server) => {
      await server.start();
      return server;
    });
    const server = await started;
    const result = await server.executeHTTPGraphQLRequest({
      httpGraphQLRequest: {
        method: request.method,
        headers: new HeaderMap(request.headers),
        search: new URL(request.url).search,
        body,
        signal: request.signal,
      },
      context: async () => context,
    });

    const init = { status: result.status ?? 200, headers: [...result.headers] };
    if (result.body.kind === "complete")
      return new Response(result.body.string, init);

    const chunks = result.body.asyncIterator;
    const stream = new ReadableStream<string>({
      async pull(controller) {
        const chunk = await chunks.next();
        if (chunk.done) controller.close();
        else controller.enqueue(chunk.value);
      },
      async cancel() {
        await chunks.return?.();
      },
    });
    return new Response(stream.pipeThrough(new TextEncoderStream()), init);
  };
}
