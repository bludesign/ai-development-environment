import { APIError } from "better-auth/api";
import * as z from "zod/v4";

import { authenticated } from "@/app/api/auth/management/http";
import { expectedUserIdHeader } from "@/lib/appearance";
import { getAppearance, saveAppearance } from "@/services/appearance";

const appearanceSchema = z.strictObject({ pureBlack: z.boolean() });

function assertExpectedUser(request: Request, userId: string) {
  // Another tab may have switched accounts since this dashboard was rendered.
  const expectedUserId = request.headers.get(expectedUserIdHeader);
  if (expectedUserId !== null && expectedUserId !== userId) {
    throw new APIError("CONFLICT", {
      message: "The signed-in account has changed. Reload the dashboard.",
    });
  }
}

export async function GET(request: Request) {
  const response = await authenticated(request, ({ userId }) => {
    assertExpectedUser(request, userId);
    return getAppearance(userId);
  });
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}

export async function PATCH(request: Request) {
  return authenticated(request, async ({ userId }) => {
    assertExpectedUser(request, userId);
    const { pureBlack } = appearanceSchema.parse(await request.json());
    return saveAppearance(userId, pureBlack);
  });
}
