import * as z from "zod/v4";

import { authenticated } from "@/app/api/auth/management/http";
import { getAppearance, saveAppearance } from "@/services/appearance";

const appearanceSchema = z.strictObject({ pureBlack: z.boolean() });

export async function GET(request: Request) {
  const response = await authenticated(request, ({ userId }) =>
    getAppearance(userId),
  );
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}

export async function PATCH(request: Request) {
  return authenticated(request, async ({ userId }) => {
    const { pureBlack } = appearanceSchema.parse(await request.json());
    return saveAppearance(userId, pureBlack);
  });
}
