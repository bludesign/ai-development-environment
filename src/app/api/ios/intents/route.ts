import { intentEndpoint } from "@/services/ios-intents/http";
import { actions } from "@/services/ios-intents/contract";
import { confirmAction } from "@/services/ios-intents/confirmation";
import { prepareAction } from "@/services/ios-intents/actions";
import { getServerServices } from "@/services/server-services";

export const runtime = "nodejs";
export const maxDuration = 60;

export async function GET(request: Request) {
  return intentEndpoint(request, async () => ({ version: 1, actions }));
}

export async function POST(request: Request) {
  return intentEndpoint(request, (user, body, ip) =>
    confirmAction(user, body, (input) =>
      prepareAction(input, getServerServices(), ip),
    ),
  );
}
