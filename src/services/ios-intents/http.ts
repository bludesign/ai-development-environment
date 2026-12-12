import {
  guardedRegistration,
  jsonResponse,
} from "@/lib/ios-registration-request";
import {
  crossOriginError,
  PrincipalResolutionError,
  principalErrorResponse,
  requireUserPrincipal,
  type UserPrincipal,
} from "@/services/auth";
import { IntentError } from "./contract";

export async function intentEndpoint(
  request: Request,
  handle: (
    user: UserPrincipal,
    body: unknown,
    ip: string | null,
  ) => Promise<unknown>,
) {
  const originError = crossOriginError(request);
  if (originError) return originError;
  let user: UserPrincipal;
  try {
    user = await requireUserPrincipal(request.headers);
  } catch (error) {
    if (error instanceof PrincipalResolutionError)
      return principalErrorResponse(error);
    return jsonResponse({ error: "Unable to verify the session." }, 503);
  }
  async function respond(body: unknown, ip: string | null) {
    try {
      return jsonResponse(await handle(user, body, ip), 200);
    } catch (error) {
      // Provider errors can include credentials, source text or private URLs.
      if (error instanceof IntentError)
        return jsonResponse({ error: error.message }, error.status);
      return jsonResponse(
        { error: "Unable to verify the item. Open AI Dev to refresh." },
        503,
      );
    }
  }
  if (request.method === "GET") return respond(null, null);
  return guardedRegistration(
    request,
    {
      namespace: "ios-intents",
      rejectionMessage: "Too many App Intent requests.",
    },
    respond,
  );
}
