"use client";
import { AppearanceSettingsCard } from "@/components/appearance/appearance-settings-card";
import { ActionCenterSettingsCard } from "@/components/action-center/action-center-settings";
import { WorktreeSettingsCard } from "@/components/worktrees/worktree-settings-card";
import { ServerUrlsSettingsCard } from "@/components/server-urls/server-urls-settings-card";
import {
  ServerUrlActionNotice,
  EndpointUrls,
  ServerUrlPicker,
} from "@/components/server-urls/server-url-controls";
import { useServerUrlSettings } from "@/hooks/use-server-url-settings";
import {
  serverUrlActionProblem,
  serverUrlOptions,
  type ServerUrlKind,
} from "@/lib/server-urls";

import {
  CheckCircle2,
  Code2,
  GitPullRequest,
  KeyRound,
  RotateCw,
  Save,
  ShieldCheck,
  Trash2,
  Unplug,
  Upload,
} from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import {
  DragEvent,
  FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useState,
} from "react";

import { DeferredPanel } from "@/components/common/deferred-panel";
import { ConfirmationDialog } from "@/components/confirmation-dialog";
import { CacheServerSettingsCard } from "@/components/cache-server/settings-card";
import { IosDeviceSettingsCard } from "@/components/devices/settings-card";
import { PushNotificationSettingsCard } from "@/components/push-notifications/push-notification-settings-card";
import { SettingsHelpLink } from "@/components/settings-help-link";
import { JiraSettingsPage } from "@/components/jira/settings-page";
import { GitLabSettingsCard } from "@/components/gitlab/settings-card";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
} from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Spinner } from "@/components/ui/spinner";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useCredentialStoreReadOnly } from "@/hooks/use-credential-store-read-only";
import { Link } from "@/i18n/navigation";
import { controlPlaneRequest } from "@/lib/control-plane-client";
import { formatDateValue } from "@/lib/date-format";
import type {
  GitHubAppSettingsView,
  GitHubSettingsView,
  GitHubViewer,
} from "@/services/github/types";

const SETTINGS_FIELDS =
  "tokenConfigured defaultJiraKeyRegex actionsNotificationPollIntervalSeconds cacheTtlSeconds updatedAt";
const APP_SETTINGS_FIELDS =
  "configured appId installationId privateKeyConfigured keyFingerprint appSlug appOwnerLogin appOwnerType accountLogin repositorySelection actionsPermission checksPermission commitStatusesPermission webhookEvents enhancedPipelineWebhooksEnabled enhancedPipelineWebhooksReady enhancedPipelineWebhooksMissing verifiedAt webhookConfigured webhookUrl webhookConfiguredAt webhookLastReceivedAt webhookLastOutcome webhookLastError updatedAt";

export function githubAppSettingsUrl(
  settings: Pick<
    GitHubAppSettingsView,
    "appSlug" | "appOwnerLogin" | "appOwnerType"
  > | null,
): string | null {
  if (!settings?.appSlug) return null;
  const slug = encodeURIComponent(settings.appSlug);
  if (settings.appOwnerType === "User") {
    return `https://github.com/settings/apps/${slug}`;
  }
  if (!settings.appOwnerLogin) return null;
  const owner = encodeURIComponent(settings.appOwnerLogin);
  if (settings.appOwnerType === "Organization") {
    return `https://github.com/organizations/${owner}/settings/apps/${slug}`;
  }
  if (settings.appOwnerType === "Enterprise") {
    return `https://github.com/enterprises/${owner}/settings/apps/${slug}`;
  }
  return null;
}

export function SettingsPage() {
  const t = useTranslations("settings");
  return (
    <section className="mx-auto flex w-full max-w-[1500px] flex-col gap-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">{t("title")}</h1>
        <p className="mt-1 text-sm text-muted-foreground">{t("description")}</p>
      </div>
      <AppearanceSettingsCard />
      <div className="grid items-start gap-6 xl:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-8">
          <SettingsGroup
            description={t("developmentGroupDescription")}
            id="settings-development"
            title={t("developmentGroup")}
          >
            <ServerUrlsSettingsCard />
            <EditorSettingsCard />
            <ActionCenterSettingsCard />
            <WorktreeSettingsCard />
          </SettingsGroup>
          <SettingsGroup
            description={t("appleGroupDescription")}
            id="settings-apple"
            title={t("appleGroup")}
          >
            <DeferredPanel>
              <IosDeviceSettingsCard />
            </DeferredPanel>
            <DeferredPanel>
              <PushNotificationSettingsCard />
            </DeferredPanel>
          </SettingsGroup>
        </div>
        <div className="min-w-0">
          <SettingsGroup
            description={t("integrationsGroupDescription")}
            id="settings-integrations"
            title={t("integrationsGroup")}
          >
            <JiraSettingsPage embedded />
            <DeferredPanel>
              <GitHubSettingsCard />
            </DeferredPanel>
            <DeferredPanel>
              <GitHubAppSettingsCard />
            </DeferredPanel>
            <DeferredPanel>
              <GitLabSettingsCard />
            </DeferredPanel>
            <DeferredPanel>
              <CacheServerSettingsCard />
            </DeferredPanel>
          </SettingsGroup>
        </div>
      </div>
    </section>
  );
}

function SettingsGroup({
  children,
  description,
  id,
  title,
}: {
  children: ReactNode;
  description: string;
  id: string;
  title: string;
}) {
  return (
    <section aria-labelledby={id} className="min-w-0 space-y-4">
      <div className="space-y-1 border-b pb-3">
        <h2 className="text-lg font-semibold tracking-tight" id={id}>
          {title}
        </h2>
        <p className="text-sm text-muted-foreground">{description}</p>
      </div>
      <div className="flex min-w-0 flex-col gap-6">{children}</div>
    </section>
  );
}

function EditorSettingsCard() {
  const t = useTranslations("editorSettings");
  const [editorVariant, setEditorVariant] = useState<
    "CODE" | "CODE_INSIDERS" | "NONE"
  >("CODE");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void controlPlaneRequest<{
        worktreeSettings: {
          editorVariant: "CODE" | "CODE_INSIDERS" | "NONE";
        };
      }>("query EditorSettings { worktreeSettings { editorVariant } }")
        .then((data) => setEditorVariant(data.worktreeSettings.editorVariant))
        .catch((value) =>
          setError(value instanceof Error ? value.message : String(value)),
        )
        .finally(() => setLoading(false));
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);

  const save = async () => {
    setBusy(true);
    try {
      await controlPlaneRequest(
        `mutation SaveEditorSettings($editorVariant: WorktreeEditorVariant!) {
          saveWorktreeSettings(editorVariant: $editorVariant) { editorVariant }
        }`,
        { editorVariant },
      );
      setNotice(t("saved"));
      setError(null);
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
      setNotice(null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center gap-2">
          <Code2 className="size-5" />
          <div>
            <CardTitle>{t("title")}</CardTitle>
            <CardDescription>{t("description")}</CardDescription>
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        {notice && (
          <Alert>
            <AlertDescription>{notice}</AlertDescription>
          </Alert>
        )}
        {loading ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Spinner /> {t("loading")}
          </p>
        ) : (
          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-64 flex-1 space-y-2">
              <Label htmlFor="editor-variant">{t("label")}</Label>
              <Select
                onValueChange={(value) =>
                  setEditorVariant(value as "CODE" | "CODE_INSIDERS" | "NONE")
                }
                value={editorVariant}
              >
                <SelectTrigger className="w-full" id="editor-variant">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="CODE">{t("code")}</SelectItem>
                  <SelectItem value="CODE_INSIDERS">{t("insiders")}</SelectItem>
                  <SelectItem value="NONE">{t("none")}</SelectItem>
                </SelectContent>
              </Select>
              <div className="space-y-1 text-xs text-muted-foreground">
                <p>{t("setupHelp")}</p>
                <div className="flex flex-wrap gap-x-3 gap-y-1">
                  <SettingsHelpLink href="https://code.visualstudio.com/download">
                    {t("downloadCode")}
                  </SettingsHelpLink>
                  <SettingsHelpLink href="https://code.visualstudio.com/insiders/">
                    {t("downloadInsiders")}
                  </SettingsHelpLink>
                </div>
              </div>
            </div>
            <Button disabled={busy} onClick={() => void save()}>
              {busy ? <Spinner /> : <Save />} {t("save")}
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function GitHubAppSettingsCard() {
  const t = useTranslations("githubAppSettings");
  const tc = useTranslations("common");
  const locale = useLocale();
  const credentialsReadOnly = useCredentialStoreReadOnly();
  const [settings, setSettings] = useState<GitHubAppSettingsView | null>(null);
  const [appId, setAppId] = useState("");
  const [installationId, setInstallationId] = useState("");
  const [privateKey, setPrivateKey] = useState("");
  const { settings: serverUrls } = useServerUrlSettings();
  const [webhookServerKind, setWebhookServerKind] =
    useState<ServerUrlKind | null>(null);
  const deploymentUrl = serverUrls
    ? (serverUrlOptions(serverUrls).find(
        (option) =>
          option.kind ===
          (webhookServerKind ?? serverUrls.defaultServerUrlKind),
      )?.url ?? "")
    : "";
  const webhookUrl = deploymentUrl
    ? `${deploymentUrl}/api/public/github/webhook`
    : "";
  const [enhancedPipelineWebhooksEnabled, setEnhancedPipelineWebhooksEnabled] =
    useState(false);
  const [draggingPem, setDraggingPem] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const appSettingsUrl = githubAppSettingsUrl(settings);
  const enhancedPipelineWebhooksBlocked =
    !settings || (settings.enhancedPipelineWebhooksMissing?.length ?? 0) > 0;

  const applySettings = useCallback((next: GitHubAppSettingsView) => {
    setSettings(next);
    setAppId(next.appId ?? "");
    setInstallationId(next.installationId ?? "");
    setPrivateKey("");
    setEnhancedPipelineWebhooksEnabled(
      next.enhancedPipelineWebhooksEnabled ?? false,
    );
  }, []);

  const load = useCallback(async () => {
    try {
      const data = await controlPlaneRequest<{
        githubAppSettings: GitHubAppSettingsView;
      }>(
        `query GitHubAppSettings { githubAppSettings { ${APP_SETTINGS_FIELDS} } }`,
      );
      applySettings(data.githubAppSettings);
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
    } finally {
      setLoading(false);
    }
  }, [applySettings]);

  useEffect(() => {
    const timeout = window.setTimeout(() => {
      void load();
    }, 0);
    return () => window.clearTimeout(timeout);
  }, [load]);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    try {
      const data = await controlPlaneRequest<{
        saveGitHubAppSettings: GitHubAppSettingsView;
      }>(
        `mutation SaveGitHubAppSettings($input: SaveGitHubAppSettingsInput!) {
          saveGitHubAppSettings(input: $input) { ${APP_SETTINGS_FIELDS} }
        }`,
        {
          input: {
            appId: appId.trim(),
            installationId: installationId.trim(),
            privateKey: privateKey || null,
            webhookUrl,
            enhancedPipelineWebhooksEnabled,
          },
        },
      );
      applySettings(data.saveGitHubAppSettings);
      setError(null);
      setNotice(privateKey && settings?.configured ? t("rotated") : t("saved"));
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
      setNotice(null);
    } finally {
      setBusy(false);
    }
  };

  const testConnection = async () => {
    setBusy(true);
    try {
      const data = await controlPlaneRequest<{
        testGitHubAppConnection: GitHubAppSettingsView;
      }>(
        `mutation TestGitHubAppConnection {
          testGitHubAppConnection { ${APP_SETTINGS_FIELDS} }
        }`,
      );
      applySettings(data.testGitHubAppConnection);
      setError(null);
      setNotice(t("connectionSucceeded"));
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
      setNotice(null);
    } finally {
      setBusy(false);
    }
  };

  const clearCredentials = async () => {
    setBusy(true);
    try {
      const data = await controlPlaneRequest<{
        clearGitHubAppCredentials: GitHubAppSettingsView;
      }>(
        `mutation ClearGitHubAppCredentials {
          clearGitHubAppCredentials { ${APP_SETTINGS_FIELDS} }
        }`,
      );
      applySettings(data.clearGitHubAppCredentials);
      setError(null);
      setNotice(t("removed"));
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
      setNotice(null);
    } finally {
      setBusy(false);
    }
  };

  const loadPemFile = async (file: File) => {
    if (!file.name.toLowerCase().endsWith(".pem")) {
      setError(t("pemFileInvalid"));
      setNotice(null);
      return;
    }
    try {
      const contents = await file.text();
      if (
        !/-----BEGIN (?:RSA )?PRIVATE KEY-----/.test(contents) ||
        !/-----END (?:RSA )?PRIVATE KEY-----/.test(contents)
      ) {
        setError(t("pemFileInvalid"));
        setNotice(null);
        return;
      }
      setPrivateKey(contents);
      setError(null);
      setNotice(t("pemFileLoaded", { filename: file.name }));
    } catch {
      setError(t("pemFileReadError"));
      setNotice(null);
    }
  };

  const dropPemFile = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDraggingPem(false);
    if (credentialsReadOnly) return;
    const file = event.dataTransfer.files.item(0);
    if (file) void loadPemFile(file);
  };

  return (
    <form onSubmit={save}>
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <ShieldCheck className="size-5" />
              <div>
                <CardTitle>{t("title")}</CardTitle>
                <CardDescription>{t("description")}</CardDescription>
              </div>
            </div>
            <Badge
              className={
                settings?.configured
                  ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                  : undefined
              }
            >
              {settings?.configured ? t("verified") : t("notConfigured")}
            </Badge>
          </div>
        </CardHeader>
        <CardContent className="space-y-5">
          {loading ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Spinner />
              {t("loading")}
            </div>
          ) : (
            <>
              {error && (
                <Alert variant="destructive">
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              )}
              {notice && (
                <Alert className="border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300">
                  <CheckCircle2 />
                  <AlertDescription className="text-current">
                    {notice}
                  </AlertDescription>
                </Alert>
              )}

              <div className="rounded-lg border bg-muted/30 p-4">
                <h3 className="font-medium">{t("setupTitle")}</h3>
                <ol className="mt-3 list-decimal space-y-3 pl-5 text-sm text-muted-foreground">
                  <li>
                    {t("stepRegister")}{" "}
                    <SettingsHelpLink href="https://github.com/settings/apps/new">
                      {t("registerLink")}
                    </SettingsHelpLink>
                  </li>
                  <li>
                    {t("stepHomepage")}{" "}
                    <code className="break-all rounded bg-muted px-1 py-0.5 text-xs text-foreground">
                      {deploymentUrl}
                    </code>
                    {t("stepHomepageSuffix")}
                  </li>
                  <li>{t("stepPermissions")}</li>
                  <li>
                    {t("stepWebhook")}{" "}
                    <code className="break-all rounded bg-muted px-1 py-0.5 text-xs text-foreground">
                      {webhookUrl}
                    </code>
                    {t("stepWebhookSuffix")}
                  </li>
                  <li>{t("stepInstall")}</li>
                  <li>
                    {t("stepInstallationId")}{" "}
                    <code className="break-all rounded bg-muted px-1 py-0.5 text-xs text-foreground">
                      https://github.com/organizations/&lt;Organization-name&gt;/settings/installations/&lt;ID&gt;
                    </code>
                    {t("stepInstallationIdSuffix")}
                  </li>
                  <li>{t("stepCredentials")}</li>
                </ol>
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <Label
                    className="mb-1.5 block text-sm font-medium"
                    htmlFor="github-app-id"
                  >
                    {t("appId")}
                  </Label>
                  <Input
                    disabled={credentialsReadOnly}
                    id="github-app-id"
                    inputMode="numeric"
                    onChange={(event) => setAppId(event.target.value)}
                    placeholder={t("appIdPlaceholder")}
                    required
                    value={appId}
                  />
                </div>
                <div>
                  <Label
                    className="mb-1.5 block text-sm font-medium"
                    htmlFor="github-installation-id"
                  >
                    {t("installationId")}
                  </Label>
                  <Input
                    disabled={credentialsReadOnly}
                    id="github-installation-id"
                    inputMode="numeric"
                    onChange={(event) => setInstallationId(event.target.value)}
                    placeholder={t("installationIdPlaceholder")}
                    required
                    value={installationId}
                  />
                </div>
              </div>

              <div>
                <Label
                  className="mb-1.5 block text-sm font-medium"
                  htmlFor="github-app-webhook-url"
                >
                  {t("webhookUrl")}
                </Label>
                <ServerUrlPicker
                  value={webhookServerKind}
                  onValueChange={setWebhookServerKind}
                />
                <EndpointUrls path="/api/public/github/webhook" />
                <ServerUrlActionNotice kind={webhookServerKind} publicHost />
                <Input
                  id="github-app-webhook-url"
                  readOnly
                  value={webhookUrl}
                />
                <p className="mt-1 text-xs text-muted-foreground">
                  {t("webhookUrlHelp")}
                </p>
              </div>

              <div className="rounded-lg border p-4">
                <div className="flex items-start gap-3">
                  <Checkbox
                    checked={enhancedPipelineWebhooksEnabled}
                    disabled={enhancedPipelineWebhooksBlocked}
                    id="github-enhanced-pipeline-webhooks"
                    onCheckedChange={(checked) =>
                      setEnhancedPipelineWebhooksEnabled(checked === true)
                    }
                  />
                  <div className="min-w-0">
                    <Label
                      className="font-medium"
                      htmlFor="github-enhanced-pipeline-webhooks"
                    >
                      {t("enhancedWebhooks")}
                    </Label>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {t("enhancedWebhooksHelp")}
                    </p>
                    {appSettingsUrl && (
                      <p className="mt-2 text-xs">
                        <SettingsHelpLink href={appSettingsUrl}>
                          {t("openAppSettings")}
                        </SettingsHelpLink>
                      </p>
                    )}
                    {settings &&
                      !settings.enhancedPipelineWebhooksReady &&
                      (settings.enhancedPipelineWebhooksMissing?.length ?? 0) >
                        0 && (
                        <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-amber-700 dark:text-amber-300">
                          {(settings.enhancedPipelineWebhooksMissing ?? []).map(
                            (requirement) => (
                              <li key={requirement}>{requirement}</li>
                            ),
                          )}
                        </ul>
                      )}
                  </div>
                </div>
              </div>

              <div>
                <Label
                  className="mb-1.5 block text-sm font-medium"
                  htmlFor="github-app-private-key"
                >
                  {t("privateKey")}
                </Label>
                <div
                  aria-label={t("privateKeyDropZone")}
                  className={`rounded-md border border-dashed p-2 transition-colors ${
                    draggingPem ? "border-primary bg-primary/5" : "border-input"
                  }`}
                  onDragEnter={(event) => {
                    event.preventDefault();
                    setDraggingPem(true);
                  }}
                  onDragLeave={() => setDraggingPem(false)}
                  onDragOver={(event) => {
                    event.preventDefault();
                    event.dataTransfer.dropEffect = "copy";
                    setDraggingPem(true);
                  }}
                  onDrop={dropPemFile}
                  role="group"
                >
                  <p className="mb-2 flex items-center gap-1.5 text-xs text-muted-foreground">
                    <Upload className="size-3.5" />
                    {t("pemDropHint")}
                  </p>
                  <Textarea
                    autoComplete="new-password"
                    className="min-h-40 border-0 bg-transparent font-mono text-xs shadow-none focus-visible:ring-0 dark:bg-transparent"
                    disabled={credentialsReadOnly}
                    id="github-app-private-key"
                    onChange={(event) => setPrivateKey(event.target.value)}
                    placeholder={
                      settings?.privateKeyConfigured
                        ? t("privateKeyPlaceholderConfigured")
                        : t("privateKeyPlaceholder")
                    }
                    required={
                      !settings?.privateKeyConfigured && !credentialsReadOnly
                    }
                    value={privateKey}
                  />
                </div>
                <p className="mt-1 text-xs text-muted-foreground">
                  {settings?.privateKeyConfigured
                    ? t("privateKeyKeepHelp")
                    : t("privateKeyHelp")}
                </p>
              </div>

              {settings?.configured && (
                <Alert className="border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300">
                  <KeyRound />
                  <AlertDescription className="text-emerald-700 dark:text-emerald-300">
                    <p className="font-medium">
                      {t("connectedAs", {
                        app: settings.appSlug ?? "—",
                        account: settings.accountLogin ?? "—",
                      })}
                    </p>
                    <p className="mt-1 text-xs">
                      {t("connectionDetails", {
                        permission: settings.actionsPermission ?? "—",
                        selection: settings.repositorySelection ?? "—",
                      })}
                    </p>
                    <p className="mt-1 text-xs">
                      {t("pipelinePermissions", {
                        checks: settings.checksPermission ?? "none",
                        statuses: settings.commitStatusesPermission ?? "none",
                      })}
                    </p>
                    {settings.verifiedAt && (
                      <p className="mt-1 text-xs">
                        {t("lastVerified", {
                          date: formatDateValue(settings.verifiedAt, "short", {
                            locale,
                          }),
                        })}
                      </p>
                    )}
                    <p className="mt-1 text-xs">
                      {settings.webhookConfigured
                        ? t("webhookConfigured", {
                            url: settings.webhookUrl ?? "—",
                          })
                        : settings.webhookUrl
                          ? t("webhookNeedsSetup")
                          : t("webhookUnavailable")}
                    </p>
                    {settings.webhookLastReceivedAt && (
                      <p className="mt-1 text-xs">
                        {t("lastWebhook", {
                          date: formatDateValue(
                            settings.webhookLastReceivedAt,
                            "short",
                            { locale },
                          ),
                          outcome: settings.webhookLastOutcome ?? "—",
                        })}
                      </p>
                    )}
                    {settings.webhookLastError && (
                      <p className="mt-1 text-xs text-destructive">
                        {settings.webhookLastError}
                      </p>
                    )}
                    {settings.keyFingerprint && (
                      <p className="mt-1 break-all font-mono text-xs">
                        {settings.keyFingerprint}
                      </p>
                    )}
                  </AlertDescription>
                </Alert>
              )}

              <div className="flex flex-wrap items-center justify-end gap-2 border-t pt-4">
                {settings?.webhookConfigured && (
                  <Button asChild className="mr-auto" variant="link">
                    <Link href="/github/webhooks">{t("viewDeliveries")}</Link>
                  </Button>
                )}
                <ConfirmationDialog
                  actionLabel={t("remove")}
                  cancelLabel={tc("cancel")}
                  description={t("confirmRemoveDescription")}
                  onConfirm={clearCredentials}
                  title={t("confirmRemove")}
                  trigger={
                    <Button
                      disabled={
                        busy || !settings?.configured || credentialsReadOnly
                      }
                      type="button"
                      variant="ghost"
                    >
                      <Trash2 />
                      {t("remove")}
                    </Button>
                  }
                />
                <Button
                  disabled={busy || !settings?.configured}
                  onClick={() => void testConnection()}
                  type="button"
                  variant="outline"
                >
                  <Unplug />
                  {t("test")}
                </Button>
                <Button
                  disabled={
                    busy ||
                    Boolean(
                      serverUrlActionProblem(
                        serverUrls,
                        webhookServerKind,
                        true,
                      ),
                    ) ||
                    (credentialsReadOnly && !settings?.configured)
                  }
                  type="submit"
                >
                  {busy ? (
                    <Spinner />
                  ) : privateKey && settings?.configured ? (
                    <RotateCw />
                  ) : (
                    <Save />
                  )}
                  {privateKey && settings?.configured ? t("rotate") : t("save")}
                </Button>
              </div>
            </>
          )}
        </CardContent>
      </Card>
    </form>
  );
}

function GitHubSettingsCard() {
  const t = useTranslations("githubSettings");
  const tc = useTranslations("common");
  const tCredentials = useTranslations("credentials");
  const credentialsReadOnly = useCredentialStoreReadOnly();
  const [settings, setSettings] = useState<GitHubSettingsView | null>(null);
  const [apiToken, setApiToken] = useState("");
  const [pollIntervalSeconds, setPollIntervalSeconds] = useState(60);
  const [connection, setConnection] = useState<GitHubViewer | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const applySettings = (next: GitHubSettingsView) => {
    setSettings(next);
    setApiToken("");
    setPollIntervalSeconds(next.actionsNotificationPollIntervalSeconds);
  };

  const load = useCallback(async () => {
    try {
      const data = await controlPlaneRequest<{
        githubSettings: GitHubSettingsView;
      }>(`query GitHubSettings { githubSettings { ${SETTINGS_FIELDS} } }`);
      applySettings(data.githubSettings);
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const timeout = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(timeout);
  }, [load]);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    try {
      const data = await controlPlaneRequest<{
        saveGitHubSettings: GitHubSettingsView;
      }>(
        `mutation SaveGitHubSettings($input: SaveGitHubSettingsInput!) {
          saveGitHubSettings(input: $input) { ${SETTINGS_FIELDS} }
        }`,
        {
          input: {
            apiToken: apiToken || null,
            actionsNotificationPollIntervalSeconds: pollIntervalSeconds,
          },
        },
      );
      applySettings(data.saveGitHubSettings);
      setConnection(null);
      setError(null);
      setNotice(t("saved"));
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
      setNotice(null);
    } finally {
      setBusy(false);
    }
  };

  const testConnection = async () => {
    setBusy(true);
    try {
      const data = await controlPlaneRequest<{
        testGitHubConnection: GitHubViewer;
      }>(
        "mutation TestGitHubConnection { testGitHubConnection { login name avatarUrl url } }",
      );
      setConnection(data.testGitHubConnection);
      setError(null);
      setNotice(t("connectionSucceeded"));
    } catch (value) {
      setConnection(null);
      setError(value instanceof Error ? value.message : String(value));
      setNotice(null);
    } finally {
      setBusy(false);
    }
  };

  const clearCredentials = async () => {
    setBusy(true);
    try {
      const data = await controlPlaneRequest<{
        clearGitHubCredentials: GitHubSettingsView;
      }>(
        `mutation ClearGitHubCredentials {
          clearGitHubCredentials { ${SETTINGS_FIELDS} }
        }`,
      );
      applySettings(data.clearGitHubCredentials);
      setConnection(null);
      setError(null);
      setNotice(t("removed"));
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
      setNotice(null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={save}>
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <GitPullRequest className="size-5" />
              <div>
                <CardTitle>{t("title")}</CardTitle>
                <CardDescription>{t("description")}</CardDescription>
              </div>
            </div>
            <Badge
              className={
                settings?.tokenConfigured
                  ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                  : undefined
              }
            >
              {settings?.tokenConfigured ? t("configured") : t("notConfigured")}
            </Badge>
          </div>
        </CardHeader>
        <CardContent className="space-y-5">
          {loading ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Spinner />
              {t("loading")}
            </div>
          ) : (
            <>
              {error && (
                <Alert variant="destructive">
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              )}
              {notice && (
                <Alert className="border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300">
                  <CheckCircle2 />
                  <AlertDescription className="text-current">
                    {notice}
                  </AlertDescription>
                </Alert>
              )}
              <div>
                <Label
                  className="mb-1.5 block text-sm font-medium"
                  htmlFor="github-token"
                >
                  {t("apiToken")}
                </Label>
                <Input
                  autoComplete="new-password"
                  disabled={credentialsReadOnly}
                  id="github-token"
                  onChange={(event) => setApiToken(event.target.value)}
                  placeholder={
                    settings?.tokenConfigured
                      ? t("tokenPlaceholderConfigured")
                      : t("tokenPlaceholder")
                  }
                  required={!settings?.tokenConfigured && !credentialsReadOnly}
                  type="password"
                  value={apiToken}
                />
                <p className="mt-1 text-xs text-muted-foreground">
                  {credentialsReadOnly
                    ? tCredentials("readOnlyNotice")
                    : settings?.tokenConfigured
                      ? t("tokenKeepHelp")
                      : t("tokenHelp")}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {t("tokenAcquireHelp")}{" "}
                  <SettingsHelpLink href="https://github.com/settings/personal-access-tokens/new">
                    {t("createToken")}
                  </SettingsHelpLink>
                </p>
              </div>
              <div>
                <Label
                  className="mb-1.5 block text-sm font-medium"
                  htmlFor="github-actions-poll-interval"
                >
                  {t("pollInterval")}
                </Label>
                <Input
                  id="github-actions-poll-interval"
                  max={3600}
                  min={30}
                  onChange={(event) =>
                    setPollIntervalSeconds(Number(event.target.value))
                  }
                  required
                  type="number"
                  value={pollIntervalSeconds}
                />
                <p className="mt-1 text-xs text-muted-foreground">
                  {t("pollIntervalHelp")}
                </p>
              </div>
              {connection && (
                <Alert className="bg-muted">
                  <div>
                    <p className="font-medium">
                      {connection.name ?? connection.login}
                    </p>
                    <a
                      className="text-sm text-primary hover:underline"
                      href={connection.url}
                      rel="noreferrer"
                      target="_blank"
                    >
                      @{connection.login}
                    </a>
                  </div>
                </Alert>
              )}
              <div className="flex flex-wrap justify-end gap-2 border-t pt-4">
                <ConfirmationDialog
                  actionLabel={t("remove")}
                  cancelLabel={tc("cancel")}
                  description={t("confirmRemoveDescription")}
                  onConfirm={clearCredentials}
                  title={t("confirmRemove")}
                  trigger={
                    <Button
                      disabled={
                        busy ||
                        !settings?.tokenConfigured ||
                        credentialsReadOnly
                      }
                      type="button"
                      variant="ghost"
                    >
                      <Trash2 />
                      {t("remove")}
                    </Button>
                  }
                />
                <Button
                  disabled={busy || !settings?.tokenConfigured}
                  onClick={() => void testConnection()}
                  type="button"
                  variant="outline"
                >
                  <Unplug />
                  {t("test")}
                </Button>
                <Button disabled={busy} type="submit">
                  {busy ? <Spinner /> : <Save />}
                  {t("save")}
                </Button>
              </div>
            </>
          )}
        </CardContent>
      </Card>
    </form>
  );
}
