import type { Viewport } from "next";
import { cookies } from "next/headers";

import { AppShell } from "@/components/app-shell";
import { AppearanceProvider } from "@/components/appearance/appearance-provider";
import { LEFT_SIDEBAR_COOKIE, RIGHT_SIDEBAR_COOKIE } from "@/lib/sidebar-state";
import { getAppearance } from "@/services/appearance";

import { getDashboardUser } from "./current-user";

// The persistent AppearanceProvider owns the dashboard's live theme colors.
export const viewport: Viewport = { themeColor: null };

export default async function DashboardLayout({
  children,
  params,
}: Readonly<{
  children: React.ReactNode;
  params: Promise<{ locale: string }>;
}>) {
  const { locale } = await params;
  const [user, cookieStore] = await Promise.all([
    getDashboardUser(locale),
    cookies(),
  ]);
  const { pureBlack } = await getAppearance(user.id);

  return (
    <AppearanceProvider
      key={user.id}
      userId={user.id}
      initialPureBlack={pureBlack}
    >
      <AppShell
        currentUser={{
          id: user.id,
          name: user.name,
          email: user.email,
          image: user.image ?? null,
        }}
        leftDefaultOpen={
          cookieStore.get(LEFT_SIDEBAR_COOKIE)?.value !== "false"
        }
        rightDefaultOpen={
          cookieStore.get(RIGHT_SIDEBAR_COOKIE)?.value !== "false"
        }
      >
        {children}
      </AppShell>
    </AppearanceProvider>
  );
}
