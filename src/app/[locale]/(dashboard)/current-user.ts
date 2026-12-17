import "server-only";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";

import { returnPathHeader, signInPath } from "@/lib/auth-return";
import { getAuth } from "@/services/auth";

// Share one request-scoped session check between the layout and Profile.
export const getDashboardUser = cache(async (locale: string) => {
  const [requestHeaders, auth] = await Promise.all([headers(), getAuth()]);
  const session = await auth.api.getSession({ headers: requestHeaders });
  if (!session)
    redirect(signInPath(locale, requestHeaders.get(returnPathHeader)));
  return session.user;
});
