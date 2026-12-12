import { intentEndpoint } from "@/services/ios-intents/http";
import { findEntities } from "@/services/ios-intents/entities";
import { getServerServices } from "@/services/server-services";

export const runtime = "nodejs";
export const maxDuration = 30;

export async function POST(request: Request) {
  return intentEndpoint(request, (_user, body) =>
    findEntities(body, getServerServices()),
  );
}
