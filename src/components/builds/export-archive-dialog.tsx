"use client";

import {
  EXPORT_METHOD_PROFILE_TYPES,
  appGroupsRequiringProfile,
  archiveProfileRequired,
  buildXcodePlatform,
  inferMacAppGroupTeam,
  profileCoversBundle,
  signingProfileIssues,
  type ArchiveBundle,
  type BuildExportMethod,
  type SigningIdentity,
  type SigningProfile,
  type SigningTeam,
} from "@ai-development-environment/agent-contract/builds";
import { useLocale, useTranslations } from "next-intl";
import { useCallback, useEffect, useMemo, useState } from "react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { createClientId } from "@/lib/browser-utils";
import { controlPlaneRequest } from "@/lib/control-plane-client";
import type { BuildPlatform } from "./types";
import {
  buildExportMethods,
  signingProfileLabels,
} from "./export-settings-form";

type SigningOptions = {
  teams: SigningTeam[];
  identities: SigningIdentity[];
  profiles: SigningProfile[];
  bundles: ArchiveBundle[];
};

const SIGNING_OPTIONS_QUERY = `query BuildSigningOptions($buildId: ID!) {
  buildSigningOptions(buildId: $buildId) {
    teams { id name }
    identities { sha1 name teamId }
    profiles {
      uuid name teamId teamName bundleId type platforms expiresAt expired xcodeManaged
      certificateSha1s appGroups
    }
    bundles {
      bundleId name relativePath embeddedProfileUuid embeddedProfileName
      platform appGroups hasRestrictedEntitlements
    }
  }
}`;
const XCODE_DEFAULT = "__XCODE_DEFAULT__";

type ExportArchiveDialogProps = {
  buildId: string;
  platform?: BuildPlatform;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: () => Promise<void>;
};

export function ExportArchiveDialog({
  open,
  ...props
}: ExportArchiveDialogProps) {
  // Reopening must inspect the agent again before offering any manual profiles.
  return open ? <ArchiveExportForm key={props.buildId} {...props} /> : null;
}

function ArchiveExportForm({
  buildId,
  platform = "IOS",
  onOpenChange,
  onSaved,
}: Omit<ExportArchiveDialogProps, "open">) {
  const t = useTranslations("builds");
  const locale = useLocale();
  const [method, setMethod] = useState<BuildExportMethod>(
    platform === "MACOS" || platform === "MAC_CATALYST"
      ? "MAC_APPLICATION"
      : "DEBUGGING",
  );
  const [signingStyle, setSigningStyle] = useState("AUTOMATIC");
  const [selectedTeam, setTeamId] = useState("");
  // Only what the user picked explicitly. Everything else is derived, so a
  // change of method or team can never leave a stale profile selected.
  const [certificateOverride, setCertificateOverride] = useState("");
  const [profileOverrides, setProfileOverrides] = useState<
    Record<string, string>
  >({});
  const [showAllProfiles, setShowAllProfiles] = useState(false);
  const [options, setOptions] = useState<SigningOptions | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [optionsError, setOptionsError] = useState<string | null>(null);
  const loading = !options && optionsError === null;

  const load = useCallback(async () => {
    try {
      const data = await controlPlaneRequest<{
        buildSigningOptions: SigningOptions;
      }>(SIGNING_OPTIONS_QUERY, { buildId });
      setOptions(data.buildSigningOptions);
      // Default the team to whatever signed the archive, which is the team the
      // project is already configured for.
      const embedded = data.buildSigningOptions.bundles
        .map((bundle) =>
          data.buildSigningOptions.profiles.find(
            (profile) => profile.uuid === bundle.embeddedProfileUuid,
          ),
        )
        .find((profile) => profile?.teamId);
      if (embedded?.teamId) setTeamId(embedded.teamId);
      else if (data.buildSigningOptions.teams.length === 1) {
        setTeamId(data.buildSigningOptions.teams[0]!.id);
      }
    } catch (value) {
      setOptionsError(value instanceof Error ? value.message : String(value));
    }
  }, [buildId]);

  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  const manual = signingStyle === "MANUAL";
  const teamId =
    selectedTeam ||
    (manual && platform === "MACOS" && method === "APP_STORE_CONNECT" && options
      ? (inferMacAppGroupTeam(options.bundles, options) ?? "")
      : "");

  // Method and team constrain which profiles and certificates are valid, so an
  // explicit pick is dropped when either changes. Adjusting during render rather
  // than in an effect avoids a pass where the selection is briefly invalid.
  const selectionKey = `${method}:${teamId}`;
  const [lastSelectionKey, setLastSelectionKey] = useState(selectionKey);
  if (selectionKey !== lastSelectionKey) {
    setLastSelectionKey(selectionKey);
    setProfileOverrides({});
    setCertificateOverride("");
  }

  const supportsProfiles = EXPORT_METHOD_PROFILE_TYPES[method] !== null;
  const profileLabels = useMemo(
    () => signingProfileLabels(options?.profiles ?? [], locale),
    [options, locale],
  );
  const installedKeys = new Set(
    options?.identities.map(({ sha1 }) => sha1.toUpperCase()),
  );
  const rows = (supportsProfiles ? (options?.bundles ?? []) : []).map(
    (bundle) => {
      const required = archiveProfileRequired(bundle, platform, {
        method,
        teamId: teamId || null,
        testFlightInternalTestingOnly: false,
      });
      const matching = (options?.profiles ?? []).filter(
        (profile) =>
          !signingProfileIssues(
            profile,
            bundle,
            method,
            teamId || null,
            platform,
          ).length &&
          (!profile.certificateSha1s?.length ||
            profile.certificateSha1s.some((hash) =>
              installedKeys.has(hash.toUpperCase()),
            )),
      );
      const embedded = matching.find(
        (profile) => profile.uuid === bundle.embeddedProfileUuid,
      );
      const override = profileOverrides[bundle.bundleId];
      const selected = override
        ? matching.find((profile) => profile.uuid === override)
        : required || method === "DEVELOPER_ID"
          ? (embedded ?? (matching.length === 1 ? matching[0] : undefined))
          : undefined;
      const requiredGroups = appGroupsRequiringProfile(
        bundle.appGroups ?? [],
        bundle.platform ?? buildXcodePlatform(platform, "PHYSICAL_DEVICE"),
        teamId || selected?.teamId,
      );
      return { bundle, matching, selected, required, requiredGroups };
    },
  );
  const profiles = Object.fromEntries(
    rows.flatMap(({ bundle, selected }) =>
      selected ? [[bundle.bundleId, selected.uuid]] : [],
    ),
  );

  // One certificate signs the whole export, so it has to appear in every chosen
  // profile. Filtering by team instead would be wrong: a profile commonly
  // accepts a certificate issued to a different team than the profile's own.
  // An agent that predates this reports no fingerprints, in which case there is
  // nothing to narrow by and the team is the best available signal.
  const restrictions = rows.flatMap(({ selected }) =>
    selected?.certificateSha1s?.length ? [selected.certificateSha1s] : [],
  );
  const identities = (options?.identities ?? []).filter((identity) =>
    restrictions.length
      ? restrictions.every((hashes) =>
          hashes.some(
            (hash) => hash.toUpperCase() === identity.sha1.toUpperCase(),
          ),
        )
      : !teamId || !identity.teamId || identity.teamId === teamId,
  );
  const invalidCertificate =
    Boolean(certificateOverride) &&
    !identities.some((identity) => identity.sha1 === certificateOverride);
  const noCommonCertificate = restrictions.length > 0 && !identities.length;
  const mixedTeams =
    new Set(rows.flatMap(({ selected }) => selected?.teamId ?? [])).size > 1;
  const manualBlocked =
    manual &&
    (loading ||
      Boolean(optionsError) ||
      !options?.bundles.length ||
      rows.some(({ required, selected }) => required && !selected) ||
      mixedTeams ||
      invalidCertificate ||
      noCommonCertificate);

  const submit = async () => {
    setBusy(true);
    try {
      await controlPlaneRequest(
        `mutation ExportArchive($input: ExportBuildArchiveInput!) {
          exportBuildArchive(input: $input) { id status }
        }`,
        {
          input: {
            buildId,
            requestId: createClientId(),
            settings: {
              method,
              signingStyle,
              teamId: teamId || null,
              signingCertificate:
                manual && certificateOverride ? certificateOverride : null,
              // xcodebuild accepts a name or a UUID here; names repeat across
              // re-downloaded profiles, so the UUID is the only stable choice.
              provisioningProfiles: manual ? profiles : {},
              uploadSymbols: true,
              manageAppVersionAndBuildNumber: true,
              testFlightInternalTestingOnly: false,
              stripSwiftSymbols: true,
              thinning: null,
              iCloudContainerEnvironment: null,
              distributionBundleIdentifier: null,
            },
          },
        },
      );
      await onSaved();
      onOpenChange(false);
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog onOpenChange={onOpenChange} open>
      {/*
        The dialog lays its sections out in a grid, whose column would otherwise
        size to the widest profile name and push the whole dialog past the
        viewport. Capping the column keeps long names inside the trigger.
      */}
      <DialogContent className="max-h-[85vh] grid-cols-[minmax(0,1fr)] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t("exportArchive")}</DialogTitle>
          <DialogDescription>{t("exportArchiveDescription")}</DialogDescription>
        </DialogHeader>
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        {optionsError && (
          <Alert variant="destructive">
            <AlertDescription>
              {t("signingOptionsFailed")} {optionsError}
            </AlertDescription>
          </Alert>
        )}
        <div className="space-y-4">
          <div className="space-y-2">
            <Label>{t("distributionMethod")}</Label>
            <Select
              onValueChange={(value) => setMethod(value as BuildExportMethod)}
              value={method}
            >
              <SelectTrigger className="w-full min-w-0">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {buildExportMethods(platform).map((value) => (
                  <SelectItem key={value} value={value}>
                    {t(`exportMethod.${value}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-2">
            <Label>{t("developmentTeam")}</Label>
            <Select
              disabled={loading || !options?.teams.length}
              onValueChange={setTeamId}
              value={teamId}
            >
              <SelectTrigger className="w-full min-w-0">
                {loading ? (
                  <Spinner />
                ) : (
                  <SelectValue placeholder={t("selectTeam")} />
                )}
              </SelectTrigger>
              <SelectContent>
                {(options?.teams ?? []).map((team) => (
                  <SelectItem key={team.id} value={team.id}>
                    {team.name} ({team.id})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {!loading && options && !options.teams.length && (
              <p className="text-xs text-muted-foreground">{t("noTeams")}</p>
            )}
            {manual && mixedTeams && (
              <p className="text-xs text-destructive">
                {t("mixedProfileTeams")}
              </p>
            )}
          </div>

          <div className="space-y-2">
            <Label>{t("signingStyle")}</Label>
            <Select onValueChange={setSigningStyle} value={signingStyle}>
              <SelectTrigger className="w-full min-w-0">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="AUTOMATIC">{t("automatic")}</SelectItem>
                <SelectItem value="MANUAL">{t("manual")}</SelectItem>
              </SelectContent>
            </Select>
          </div>

          {manual && (
            <>
              <div className="space-y-2">
                <Label>{t("signingCertificate")}</Label>
                <Select
                  disabled={
                    loading || (!identities.length && !certificateOverride)
                  }
                  onValueChange={(value) =>
                    setCertificateOverride(value === XCODE_DEFAULT ? "" : value)
                  }
                  value={certificateOverride || XCODE_DEFAULT}
                >
                  <SelectTrigger className="w-full min-w-0">
                    <SelectValue placeholder={t("certificateAutomatic")} />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={XCODE_DEFAULT}>
                      {t("certificateAutomatic")}
                    </SelectItem>
                    {invalidCertificate && (
                      <SelectItem disabled value={certificateOverride}>
                        {options?.identities.find(
                          (identity) => identity.sha1 === certificateOverride,
                        )?.name ?? certificateOverride}
                      </SelectItem>
                    )}
                    {identities.map((identity) => (
                      <SelectItem key={identity.sha1} value={identity.sha1}>
                        {identity.name} · {identity.sha1.slice(0, 10)}…
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {(noCommonCertificate || invalidCertificate) && (
                  <p className="text-xs text-destructive">
                    {noCommonCertificate
                      ? t("noCommonCertificate")
                      : t("certificateMayNotMatch")}
                  </p>
                )}
              </div>

              {!loading && options && !options.bundles.length && (
                <p className="text-xs text-destructive">
                  {t("noArchiveBundles")}
                </p>
              )}
              {supportsProfiles && (
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <Label>{t("provisioningProfiles")}</Label>
                    <Button
                      onClick={() => setShowAllProfiles((value) => !value)}
                      size="sm"
                      type="button"
                      variant="ghost"
                    >
                      {showAllProfiles
                        ? t("showMatching")
                        : t("showAllProfiles")}
                    </Button>
                  </div>
                  {loading && <Spinner />}
                  {rows.map((row) => {
                    const {
                      bundle,
                      matching,
                      selected,
                      required,
                      requiredGroups,
                    } = row;
                    const listed = showAllProfiles
                      ? (options?.profiles ?? []).filter((profile) =>
                          profileCoversBundle(
                            profile.bundleId,
                            bundle.bundleId,
                          ),
                        )
                      : matching;
                    return (
                      <div
                        className="rounded-lg border p-2"
                        key={bundle.bundleId}
                      >
                        <p className="text-sm font-medium">{bundle.name}</p>
                        <p className="mb-2 break-all font-mono text-xs text-muted-foreground">
                          {bundle.bundleId}
                        </p>
                        {!!requiredGroups.length && (
                          <p className="mb-2 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                            {t("requiredAppGroups", {
                              groups: requiredGroups.join(", "),
                            })}
                          </p>
                        )}
                        <Select
                          onValueChange={(value) =>
                            setProfileOverrides((current) => ({
                              ...current,
                              [bundle.bundleId]: value,
                            }))
                          }
                          value={
                            selected?.uuid ?? (required ? "" : XCODE_DEFAULT)
                          }
                        >
                          <SelectTrigger
                            aria-label={t("profileForBundle", {
                              bundleId: bundle.bundleId,
                            })}
                            className="w-full min-w-0"
                          >
                            <SelectValue placeholder={t("selectProfile")} />
                          </SelectTrigger>
                          <SelectContent>
                            {!required && (
                              <SelectItem value={XCODE_DEFAULT}>
                                {t("defaultProvisioningProfile")}
                              </SelectItem>
                            )}
                            {listed.map((profile) => (
                              <SelectItem
                                disabled={!matching.includes(profile)}
                                key={profile.uuid}
                                value={profile.uuid}
                              >
                                {profileLabels.get(profile.uuid) ??
                                  profile.name}
                                {profile.expired
                                  ? ` (${t("profileExpired")})`
                                  : ""}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        {required && !selected && (
                          <p className="mt-1 text-xs text-destructive">
                            {matching.length > 1
                              ? t("multipleMatchingProfiles")
                              : t("noMatchingProfiles")}
                          </p>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>
        <DialogFooter>
          <Button onClick={() => onOpenChange(false)} variant="outline">
            {t("cancel")}
          </Button>
          <Button
            disabled={busy || manualBlocked}
            onClick={() => void submit()}
          >
            {busy && <Spinner />} {t("exportArchive")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
