"use client";

import { useTranslations } from "next-intl";

import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";

import { useAppearance } from "./appearance-provider";

export function AppearanceSettingsCard() {
  const t = useTranslations("appearance");
  const appearance = useAppearance();
  if (!appearance) throw new Error("AppearanceProvider is required");

  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2>{t("title")}</h2>
        </CardTitle>
      </CardHeader>
      <CardContent>
        <div className="flex items-center justify-between gap-4">
          <div className="space-y-1">
            <Label htmlFor="pure-black">{t("pureBlack")}</Label>
            <p
              className="text-sm text-muted-foreground"
              id="pure-black-description"
            >
              {t("description")}
            </p>
          </div>
          <Switch
            id="pure-black"
            aria-describedby="pure-black-description"
            checked={appearance.pureBlack}
            disabled={appearance.saving}
            onCheckedChange={appearance.setPureBlack}
          />
        </div>
        {appearance.saveFailed && (
          <p role="alert" className="mt-2 text-sm text-destructive">
            {t("saveError")}
          </p>
        )}
      </CardContent>
    </Card>
  );
}
