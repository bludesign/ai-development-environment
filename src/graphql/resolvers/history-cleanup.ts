import type { GraphQLContext } from "@/services/graphql-server/graphql-server.service";
import type { DeleteOlderThanInput } from "@/services/history-cleanup/candidates";
import type {
  HistoryCleanupService,
  PreviewOptions,
} from "@/services/history-cleanup/history-cleanup.service";

function requireControlPlane(context: GraphQLContext) {
  if (context.agentId)
    throw new Error(
      "Agent credentials cannot perform control-plane operations",
    );
}

export const createHistoryCleanupResolvers = (
  service: HistoryCleanupService,
) => ({
  Query: {
    previewDeleteOlderThan: (
      _root: unknown,
      { input, ...page }: PreviewOptions & { input: DeleteOlderThanInput },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.preview(input, page);
    },
  },
  Mutation: {
    deleteOlderThan: (
      _root: unknown,
      {
        input,
        previewToken,
      }: { input: DeleteOlderThanInput; previewToken: string },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.delete(input, previewToken);
    },
  },
});
