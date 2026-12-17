import { getTranslations } from "next-intl/server";

import { AccountAvatar } from "@/components/auth/account-avatar";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

import { getDashboardUser } from "../current-user";

export default async function ProfilePage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  const [user, t] = await Promise.all([
    getDashboardUser(locale),
    getTranslations("profile"),
  ]);
  const memberSince = user.createdAt.toLocaleDateString(locale, {
    dateStyle: "long",
    timeZone: "UTC",
  });

  return (
    <section className="space-y-6">
      <h1 className="text-2xl font-semibold tracking-tight">{t("title")}</h1>
      <Card className="@container max-w-3xl">
        <CardHeader>
          <CardTitle>
            <h2>{t("accountDetails")}</h2>
          </CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-4 @lg:flex-row @lg:items-center @lg:justify-between">
          <div className="flex min-w-0 flex-col gap-3 @3xs:flex-row @3xs:items-center">
            <AccountAvatar user={user} large />
            <div className="min-w-0 wrap-anywhere">
              <p className="text-base font-semibold">{user.name}</p>
              <p className="text-muted-foreground">{user.email}</p>
            </div>
          </div>
          <dl className="shrink-0">
            <dt className="text-muted-foreground">{t("memberSince")}</dt>
            <dd>
              <time dateTime={user.createdAt.toISOString()}>{memberSince}</time>
            </dd>
          </dl>
        </CardContent>
      </Card>
    </section>
  );
}
