"use client";

import {
  BUILD_EXPORT_METHODS,
  EXPORT_METHOD_PROFILE_TYPES,
  profileCoversBundle,
  type BuildExportMethod,
  type BuildSigningRequirement,
} from "@ai-development-environment/agent-contract/builds";
import { Plus, RefreshCw, ScanSearch, Trash2 } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";

import { SearchableSelect } from "@/components/common/searchable-select";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import {
  controlPlaneRequest,
  controlPlaneSubscriptions,
} from "@/lib/control-plane-client";
import { formatDateValue } from "@/lib/date-format";
import type { BuildPlatform } from "./types";

export type ExportSettingsValue = {
  method: BuildExportMethod;
  signingStyle: "AUTOMATIC" | "MANUAL";
  teamId: string | null;
  signingCertificate: string | null;
  provisioningProfiles: Record<string, string>;
  uploadSymbols: boolean;
  manageAppVersionAndBuildNumber: boolean;
  testFlightInternalTestingOnly: boolean;
  stripSwiftSymbols: boolean;
  thinning: string | null;
  iCloudContainerEnvironment: "Development" | "Production" | null;
  distributionBundleIdentifier: string | null;
};

export function buildExportMethods(platform?: BuildPlatform) {
  const mac = platform === "MACOS" || platform === "MAC_CATALYST";
  return BUILD_EXPORT_METHODS.filter(
    (method) =>
      method === "APP_STORE_CONNECT" ||
      mac === (method === "MAC_APPLICATION" || method === "DEVELOPER_ID"),
  );
}

export function exportSettingsForPlatform(
  platform: BuildPlatform,
  settings?: Record<string, unknown> | null,
): ExportSettingsValue {
  const value = {
    ...DEFAULT_EXPORT_SETTINGS,
    ...settings,
  } as ExportSettingsValue;
  const mac = platform === "MACOS" || platform === "MAC_CATALYST";
  return {
    ...value,
    method: buildExportMethods(platform).includes(value.method)
      ? value.method
      : mac
        ? "MAC_APPLICATION"
        : "DEBUGGING",
    thinning: mac ? null : value.thinning,
  };
}

export const DEFAULT_EXPORT_SETTINGS: ExportSettingsValue = {
  method: "DEBUGGING",
  signingStyle: "AUTOMATIC",
  teamId: null,
  signingCertificate: null,
  provisioningProfiles: {},
  uploadSymbols: true,
  manageAppVersionAndBuildNumber: true,
  testFlightInternalTestingOnly: false,
  stripSwiftSymbols: true,
  thinning: null,
  iCloudContainerEnvironment: null,
  distributionBundleIdentifier: null,
};

type SigningInventory = {
  agentCount: number;
  certificates: Array<{
    sha1: string;
    name: string;
    teamId: string | null;
    hasPrivateKey: boolean;
    installedAgents: Array<{ id: string }>;
  }>;
  profiles: Array<{
    uuid: string;
    name: string;
    profileType: string;
    bundleId: string;
    teamId: string | null;
    platforms: string[];
    expiresAt: string | null;
    expired: boolean;
    certificateSha1s: string[];
    installedAgents: Array<{ id: string }>;
  }>;
};

export function signingProfileLabels(
  profiles: Pick<
    SigningInventory["profiles"][number],
    "uuid" | "name" | "expiresAt"
  >[],
  locale: string,
) {
  const names = new Map<string, number>();
  for (const { name } of profiles) {
    names.set(name, (names.get(name) ?? 0) + 1);
  }
  return new Map(
    profiles.map(({ uuid, name, expiresAt }) => {
      const expiry = expiresAt
        ? formatDateValue(expiresAt, "short", { locale, showTime: false })
        : null;
      const label = expiry ? `${name} — ${expiry}` : name;
      return [uuid, names.get(name)! > 1 ? `${label} · ${uuid}` : label];
    }),
  );
}

type RefreshJob = {
  id: string;
  agentId: string;
  status:
    "QUEUED" | "RUNNING" | "SUCCEEDED" | "FAILED" | "CANCELLED" | "TIMED_OUT";
  error: string | null;
};

const TERMINAL_REFRESH_STATUSES = new Set<RefreshJob["status"]>([
  "SUCCEEDED",
  "FAILED",
  "CANCELLED",
  "TIMED_OUT",
]);

function profileSupportsPlatform(
  profilePlatforms: string[],
  requirementPlatform: string | null,
): boolean {
  if (!requirementPlatform || profilePlatforms.length === 0) return true;
  const aliases =
    requirementPlatform === "watchOS"
      ? ["watchOS", "iOS"]
      : requirementPlatform === "visionOS"
        ? ["visionOS", "xrOS"]
        : [requirementPlatform];
  return aliases.some((platform) => profilePlatforms.includes(platform));
}

export function ExportSettingsForm({
  value,
  onChange,
  onParseSigningRequirements,
  platform,
  disabled: parentDisabled = false,
}: {
  value: ExportSettingsValue;
  onChange: (value: ExportSettingsValue) => void;
  onParseSigningRequirements?: () => Promise<BuildSigningRequirement[]>;
  platform?: BuildPlatform;
  disabled?: boolean;
}) {
  const t = useTranslations("builds");
  const tp = useTranslations("provisioningProfiles");
  const locale = useLocale();
  const [requirements, setRequirements] = useState<BuildSigningRequirement[]>(
    () =>
      Object.keys(value.provisioningProfiles).map((bundleId) => ({
        bundleId,
        name: bundleId,
        target: bundleId,
        platform: null,
        teamId: null,
        provisioningProfileSpecifier: null,
      })),
  );
  const [requirementsParsed, setRequirementsParsed] = useState(false);
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const [parsingRequirements, setParsingRequirements] = useState(false);
  // Parsing merges the current draft with newly discovered requirements.
  const disabled = parentDisabled || parsingRequirements;
  const [requirementsError, setRequirementsError] = useState<string | null>(
    null,
  );
  const [manualBundleId, setManualBundleId] = useState("");
  const [manualBundleIds, setManualBundleIds] = useState<Set<string>>(
    () => new Set(Object.keys(value.provisioningProfiles)),
  );
  const manualBundleInputId = useId();
  const [inventory, setInventory] = useState<SigningInventory | null>(null);
  const [inventoryError, setInventoryError] = useState<string | null>(null);
  const [refreshJobs, setRefreshJobs] = useState<RefreshJob[]>([]);
  const [startingRefresh, setStartingRefresh] = useState(false);

  const loadInventory = useCallback(async () => {
    try {
      const data = await controlPlaneRequest<{
        signingAgents: Array<{ supported: boolean }>;
        signingCertificates: SigningInventory["certificates"];
        signingProfiles: SigningInventory["profiles"];
      }>(`query ExportSigningInventory {
        signingAgents { supported }
        signingCertificates { sha1 name teamId hasPrivateKey installedAgents { id } }
        signingProfiles {
          uuid name profileType bundleId teamId platforms expiresAt expired
          certificateSha1s installedAgents { id }
        }
      }`);
      setInventory({
        agentCount: data.signingAgents.filter((agent) => agent.supported)
          .length,
        certificates: data.signingCertificates,
        profiles: data.signingProfiles,
      });
      setInventoryError(null);
    } catch (error) {
      setInventory(
        (current) =>
          current ?? { agentCount: 0, certificates: [], profiles: [] },
      );
      setInventoryError(error instanceof Error ? error.message : String(error));
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => void loadInventory(), 0);
    return () => window.clearTimeout(timer);
  }, [loadInventory]);

  const applyRefreshJob = useCallback((job: RefreshJob) => {
    setRefreshJobs((current) => {
      const index = current.findIndex((item) => item.id === job.id);
      if (index < 0) return [...current, job];
      const previous = current[index]!;
      if (previous.status === job.status && previous.error === job.error) {
        return current;
      }
      const next = [...current];
      next[index] = job;
      return next;
    });
  }, []);

  const refreshJobIds = refreshJobs
    .map((job) => job.id)
    .sort()
    .join(",");

  useEffect(() => {
    if (!refreshJobIds) return;
    const ids = refreshJobIds.split(",");
    const unsubscribers = ids.map((id) =>
      controlPlaneSubscriptions().subscribe<{ agentJobChanged: RefreshJob }>(
        {
          query: `subscription ExportSigningInventoryJobChanged($id: ID!) {
            agentJobChanged(jobId: $id) { id agentId status error }
          }`,
          variables: { id },
        },
        {
          next: (value) => {
            if (value.data?.agentJobChanged) {
              applyRefreshJob(value.data.agentJobChanged);
            }
          },
          error: () => undefined,
          complete: () => undefined,
        },
      ),
    );
    const reconcile = async () => {
      // One read for every job, however many agents are refreshing.
      try {
        for (let offset = 0; offset < ids.length; offset += 200) {
          const data = await controlPlaneRequest<{
            agentJobsByIds: RefreshJob[];
          }>(
            `query ExportSigningInventoryJobs($ids: [ID!]!) {
                agentJobsByIds(ids: $ids) { id agentId status error }
              }`,
            { ids: ids.slice(offset, offset + 200) },
          );
          data.agentJobsByIds.forEach(applyRefreshJob);
        }
      } catch {
        // The subscription remains the primary progress channel.
      }
    };
    void reconcile();
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "hidden") void reconcile();
    }, 2_000);
    return () => {
      unsubscribers.forEach((unsubscribe) => unsubscribe());
      window.clearInterval(timer);
    };
  }, [applyRefreshJob, refreshJobIds]);

  useEffect(() => {
    if (
      !refreshJobs.length ||
      !refreshJobs.every((job) => TERMINAL_REFRESH_STATUSES.has(job.status))
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      void loadInventory().then(() => {
        const failures = refreshJobs.filter(
          (job) => job.status !== "SUCCEEDED",
        );
        if (failures.length) {
          setInventoryError(
            failures
              .map((job) => job.error || `${job.agentId}: ${job.status}`)
              .join("; "),
          );
        }
        setRefreshJobs([]);
      });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [loadInventory, refreshJobs]);

  const refreshInventory = async () => {
    setStartingRefresh(true);
    setInventoryError(null);
    setRefreshJobs([]);
    try {
      const data = await controlPlaneRequest<{
        refreshSigningAssets: RefreshJob[];
      }>(`mutation RefreshExportSigningInventory {
        refreshSigningAssets { id agentId status error }
      }`);
      setRefreshJobs(data.refreshSigningAssets);
      if (!data.refreshSigningAssets.length) {
        setInventoryError(tp("noRefreshAgents"));
      }
    } catch (error) {
      setInventoryError(error instanceof Error ? error.message : String(error));
    } finally {
      setStartingRefresh(false);
    }
  };

  const refreshingInventory =
    startingRefresh ||
    refreshJobs.some((job) => !TERMINAL_REFRESH_STATUSES.has(job.status));
  const completedRefreshJobs = refreshJobs.filter((job) =>
    TERMINAL_REFRESH_STATUSES.has(job.status),
  ).length;
  const teams = useMemo(
    () => [
      ...new Set(
        [
          ...(inventory?.certificates ?? []),
          ...(inventory?.profiles ?? []),
        ].flatMap((item) => item.teamId ?? []),
      ),
    ],
    [inventory],
  );
  const selectedCertificate = inventory?.certificates.find(
    (certificate) => certificate.sha1 === value.signingCertificate,
  );
  const profileLabels = useMemo(
    () => signingProfileLabels(inventory?.profiles ?? [], locale),
    [inventory, locale],
  );
  const checkArchiveProfiles =
    EXPORT_METHOD_PROFILE_TYPES[value.method] !== null &&
    value.method !== "DEVELOPER_ID";
  // Project settings don't show which entitlements the Mac archive will claim.
  const deferMacProfiles =
    platform === "MACOS" &&
    value.method === "APP_STORE_CONNECT" &&
    !value.testFlightInternalTestingOnly;
  const selectedProfileIds = Object.values(value.provisioningProfiles);
  const selectedProfiles = selectedProfileIds.flatMap((uuid) => {
    const profile = inventory?.profiles.find((entry) => entry.uuid === uuid);
    return profile ? [profile] : [];
  });
  const knowsAcceptedCertificates =
    selectedProfileIds.length > 0 &&
    selectedProfiles.length === selectedProfileIds.length &&
    selectedProfiles.every((profile) => profile.certificateSha1s.length > 0);
  const certificateIsRecommended = (
    certificate: NonNullable<typeof inventory>["certificates"][number],
  ) =>
    knowsAcceptedCertificates
      ? selectedProfiles.every((profile) =>
          profile.certificateSha1s
            .map((sha1) => sha1.toUpperCase())
            .includes(certificate.sha1.toUpperCase()),
        )
      : !value.teamId || certificate.teamId === value.teamId;
  const availableCertificates = (inventory?.certificates ?? [])
    .filter((certificate) => certificate.hasPrivateKey)
    .sort((left, right) => {
      const recommendationOrder =
        Number(certificateIsRecommended(right)) -
        Number(certificateIsRecommended(left));
      return recommendationOrder || left.name.localeCompare(right.name);
    });
  const selectedCertificateAvailable = availableCertificates.some(
    (certificate) => certificate.sha1 === value.signingCertificate,
  );
  const update = <K extends keyof ExportSettingsValue>(
    key: K,
    next: ExportSettingsValue[K],
  ) => onChange({ ...value, [key]: next });

  const matchingProfiles = (
    requirement: BuildSigningRequirement,
    teamId = value.teamId,
  ) =>
    (inventory?.profiles ?? [])
      .filter(
        (profile) =>
          profile.profileType === EXPORT_METHOD_PROFILE_TYPES[value.method] &&
          !profile.expired &&
          profileCoversBundle(profile.bundleId, requirement.bundleId) &&
          profileSupportsPlatform(profile.platforms, requirement.platform) &&
          (!selectedCertificate ||
            !profile.certificateSha1s.length ||
            profile.certificateSha1s.some(
              (sha1) =>
                sha1.toUpperCase() === selectedCertificate.sha1.toUpperCase(),
            )) &&
          (!teamId || !profile.teamId || profile.teamId === teamId),
      )
      .sort((left, right) =>
        (right.expiresAt ?? "").localeCompare(left.expiresAt ?? ""),
      );

  const selectableProfiles = (requirement: BuildSigningRequirement) => {
    const recommendedIds = new Set(
      matchingProfiles(requirement).map((profile) => profile.uuid),
    );
    return (inventory?.profiles ?? [])
      .filter((profile) => !profile.expired)
      .sort((left, right) => {
        const recommendationOrder =
          Number(recommendedIds.has(right.uuid)) -
          Number(recommendedIds.has(left.uuid));
        return (
          recommendationOrder ||
          (right.expiresAt ?? "").localeCompare(left.expiresAt ?? "") ||
          left.name.localeCompare(right.name)
        );
      });
  };

  const addManualBundleId = () => {
    const bundleId = manualBundleId.trim();
    if (
      !bundleId ||
      requirements.some((requirement) => requirement.bundleId === bundleId)
    ) {
      return;
    }
    setRequirements((current) => [
      ...current,
      {
        bundleId,
        name: bundleId,
        target: bundleId,
        platform: null,
        teamId: value.teamId,
        provisioningProfileSpecifier: null,
      },
    ]);
    setManualBundleIds((current) => new Set(current).add(bundleId));
    setManualBundleId("");
  };

  const setProfile = (bundleId: string, uuid: string) => {
    const provisioningProfiles = { ...value.provisioningProfiles };
    if (uuid) provisioningProfiles[bundleId] = uuid;
    else delete provisioningProfiles[bundleId];
    update("provisioningProfiles", provisioningProfiles);
  };

  const removeManualBundleId = (bundleId: string) => {
    setRequirements((current) =>
      current.filter((requirement) => requirement.bundleId !== bundleId),
    );
    setManualBundleIds((current) => {
      const next = new Set(current);
      next.delete(bundleId);
      return next;
    });
    setProfile(bundleId, "");
  };

  const parseRequirements = async () => {
    if (!onParseSigningRequirements) return;
    setParsingRequirements(true);
    setRequirementsError(null);
    try {
      const parsed = await onParseSigningRequirements();
      // A different platform, source, or Xcode may now own the parent form.
      if (!active.current) return;
      const parsedBundleIds = new Set(
        parsed.map((requirement) => requirement.bundleId),
      );
      // An incomplete parse must not erase saved or manually selected mappings.
      // Keep omitted rows removable, just like bundle IDs added by hand.
      const preservedManualRequirements = requirements.filter(
        (requirement) =>
          (manualBundleIds.has(requirement.bundleId) ||
            Object.hasOwn(value.provisioningProfiles, requirement.bundleId)) &&
          !parsedBundleIds.has(requirement.bundleId),
      );
      const mergedRequirements = [...parsed, ...preservedManualRequirements];
      setRequirements(mergedRequirements);
      setManualBundleIds(
        new Set(preservedManualRequirements.map(({ bundleId }) => bundleId)),
      );
      setRequirementsParsed(true);
      const parsedTeams = [
        ...new Set(parsed.flatMap((requirement) => requirement.teamId ?? [])),
      ];
      const nextTeamId =
        value.teamId ?? (parsedTeams.length === 1 ? parsedTeams[0]! : null);
      const provisioningProfiles = { ...value.provisioningProfiles };
      for (const requirement of mergedRequirements) {
        if (Object.hasOwn(provisioningProfiles, requirement.bundleId)) continue;
        const candidates = matchingProfiles(requirement, nextTeamId);
        const configured = requirement.provisioningProfileSpecifier;
        const named = candidates.filter(
          (profile) => profile.name === configured,
        );
        // Multiple profiles with the same name can grant different App Groups.
        // Leave uncertain rows open for the user or the archive inspection.
        const selected =
          candidates.find((profile) => profile.uuid === configured) ??
          (named.length === 1 ? named[0] : undefined) ??
          (!deferMacProfiles && candidates.length === 1
            ? candidates[0]
            : undefined);
        if (selected)
          provisioningProfiles[requirement.bundleId] = selected.uuid;
      }
      onChange({
        ...value,
        teamId: nextTeamId,
        provisioningProfiles,
      });
    } catch (error) {
      setRequirementsError(
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      setParsingRequirements(false);
    }
  };

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4 rounded-xl border p-4 sm:grid-cols-2">
      <div className="grid grid-cols-[minmax(0,1fr)] gap-4 sm:col-span-2 sm:grid-cols-3">
        <div className="space-y-2">
          <Label>{t("distributionMethod")}</Label>
          <Select
            disabled={disabled}
            onValueChange={(next) =>
              update("method", next as ExportSettingsValue["method"])
            }
            value={
              buildExportMethods(platform).includes(value.method)
                ? value.method
                : ""
            }
          >
            <SelectTrigger>
              <SelectValue placeholder={t("distributionMethod")} />
            </SelectTrigger>
            <SelectContent>
              {buildExportMethods(platform).map((method) => (
                <SelectItem key={method} value={method}>
                  {t(`exportMethod.${method}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-2">
          <Label>{t("signingStyle")}</Label>
          <Select
            disabled={disabled}
            onValueChange={(next) =>
              update(
                "signingStyle",
                next as ExportSettingsValue["signingStyle"],
              )
            }
            value={value.signingStyle}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="AUTOMATIC">{t("automatic")}</SelectItem>
              <SelectItem value="MANUAL">{t("manual")}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-2">
          <Label>{t("developmentTeam")}</Label>
          {teams.length ? (
            <SearchableSelect
              ariaLabel={t("developmentTeam")}
              disabled={disabled}
              emptyMessage={t("noMatchingOptions")}
              onValueChange={(next) => update("teamId", next)}
              options={teams.map((team) => ({ value: team, label: team }))}
              placeholder={t("selectTeam")}
              searchPlaceholder={t("searchTeams")}
              value={value.teamId ?? ""}
            />
          ) : (
            <Input
              aria-label={t("developmentTeam")}
              disabled={disabled}
              onChange={(event) => update("teamId", event.target.value || null)}
              placeholder="ABCDE12345"
              value={value.teamId ?? ""}
            />
          )}
        </div>
      </div>
      <div className="space-y-2 sm:col-span-2">
        <Label>{t("signingCertificate")}</Label>
        {inventory?.certificates.length ? (
          <SearchableSelect
            ariaLabel={t("signingCertificate")}
            disabled={disabled}
            emptyMessage={t("noMatchingOptions")}
            onValueChange={(next) =>
              update("signingCertificate", next === "AUTOMATIC" ? null : next)
            }
            options={[
              { value: "AUTOMATIC", label: t("certificateAutomatic") },
              ...(value.signingCertificate && !selectedCertificateAvailable
                ? [
                    {
                      value: value.signingCertificate,
                      label: `${value.signingCertificate} · ${t("savedValueUnavailable")}`,
                    },
                  ]
                : []),
              ...availableCertificates.map((certificate) => ({
                value: certificate.sha1,
                label: `${certificate.name} · ${certificate.sha1.slice(0, 10)}…`,
                description: certificateIsRecommended(certificate)
                  ? undefined
                  : t("certificateMayNotMatch"),
                keywords: certificate.teamId ?? undefined,
              })),
            ]}
            placeholder={t("certificateAutomatic")}
            searchPlaceholder={t("searchCertificates")}
            showSelectedDetails
            value={value.signingCertificate ?? "AUTOMATIC"}
          />
        ) : (
          <Input
            aria-label={t("signingCertificate")}
            disabled={disabled}
            onChange={(event) =>
              update("signingCertificate", event.target.value || null)
            }
            placeholder={t("certificateAutomatic")}
            value={value.signingCertificate ?? ""}
          />
        )}
      </div>
      {selectedCertificate &&
        inventory &&
        selectedCertificate.installedAgents.length < inventory.agentCount && (
          <Alert className="sm:col-span-2">
            <AlertDescription>
              {t("signingAssetCoverageWarning", {
                installed: selectedCertificate.installedAgents.length,
                total: inventory.agentCount,
              })}
            </AlertDescription>
          </Alert>
        )}
      {value.signingStyle === "MANUAL" && (
        <div className="space-y-2 sm:col-span-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <Label>{t("provisioningProfiles")}</Label>
              <p className="mt-1 text-xs text-muted-foreground">
                {t("parseProvisioningProfilesHelp")}
              </p>
              {checkArchiveProfiles && (
                <p className="mt-1 text-xs text-muted-foreground">
                  {t("archiveProfileCheck")}
                </p>
              )}
            </div>
            <div className="flex flex-wrap gap-2">
              <Button
                disabled={disabled || refreshingInventory || !inventory}
                onClick={() => void refreshInventory()}
                size="sm"
                type="button"
                variant="outline"
              >
                <RefreshCw
                  className={refreshingInventory ? "animate-spin" : undefined}
                />
                {tp("refresh")}
              </Button>
              {onParseSigningRequirements && (
                <Button
                  disabled={disabled || refreshingInventory || !inventory}
                  onClick={() => void parseRequirements()}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  {parsingRequirements ? <Spinner /> : <ScanSearch />}
                  {t(
                    requirementsParsed
                      ? "reparseProvisioningProfiles"
                      : "parseProvisioningProfiles",
                  )}
                </Button>
              )}
            </div>
          </div>
          {refreshJobs.length > 0 && (
            <p className="text-xs text-muted-foreground">
              {tp("refreshProgress", {
                complete: completedRefreshJobs,
                total: refreshJobs.length,
              })}
            </p>
          )}
          {inventoryError && (
            <Alert variant="destructive">
              <AlertDescription>{inventoryError}</AlertDescription>
            </Alert>
          )}
          <div className="grid gap-2 rounded-lg border border-dashed p-3 sm:grid-cols-[minmax(0,1fr)_auto]">
            <div className="space-y-2">
              <Label htmlFor={manualBundleInputId}>
                {t("manualBundleIdentifier")}
              </Label>
              <Input
                disabled={disabled}
                id={manualBundleInputId}
                onChange={(event) => setManualBundleId(event.target.value)}
                placeholder={t("manualBundleIdentifierPlaceholder")}
                value={manualBundleId}
              />
              <p className="text-xs text-muted-foreground">
                {t("manualBundleIdentifierHelp")}
              </p>
            </div>
            <Button
              className="sm:self-end"
              disabled={
                disabled ||
                !manualBundleId.trim() ||
                requirements.some(
                  (requirement) =>
                    requirement.bundleId === manualBundleId.trim(),
                )
              }
              onClick={addManualBundleId}
              type="button"
              variant="outline"
            >
              <Plus />
              {t("addBundleIdentifier")}
            </Button>
          </div>
          {requirementsError && (
            <Alert variant="destructive">
              <AlertDescription>{requirementsError}</AlertDescription>
            </Alert>
          )}
          {!requirements.length && requirementsParsed && (
            <p className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">
              {t("noSigningRequirements")}
            </p>
          )}
          {!requirements.length && !requirementsParsed && (
            <p className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">
              {t("parseProvisioningProfilesEmpty")}
            </p>
          )}
          {requirements.map((requirement) => {
            const candidates = matchingProfiles(requirement);
            const candidateIds = new Set(
              candidates.map((profile) => profile.uuid),
            );
            const profiles = selectableProfiles(requirement);
            const selected =
              value.provisioningProfiles[requirement.bundleId] ?? "";
            const selectedAvailable = profiles.some(
              (profile) => profile.uuid === selected,
            );
            return (
              <div className="rounded-lg border p-3" key={requirement.bundleId}>
                <div className="mb-2 flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <p className="font-medium [overflow-wrap:anywhere]">
                      {requirement.name}
                    </p>
                    <p className="font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">
                      {requirement.bundleId}
                    </p>
                    <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                      {[
                        requirement.target,
                        requirement.platform,
                        requirement.teamId,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </p>
                  </div>
                  {manualBundleIds.has(requirement.bundleId) && (
                    <Button
                      aria-label={t("removeBundleIdentifier", {
                        bundleId: requirement.bundleId,
                      })}
                      disabled={disabled}
                      onClick={() => removeManualBundleId(requirement.bundleId)}
                      size="icon-sm"
                      type="button"
                      variant="ghost"
                    >
                      <Trash2 />
                    </Button>
                  )}
                </div>
                <SearchableSelect
                  ariaLabel={t("profileForBundle", {
                    bundleId: requirement.bundleId,
                  })}
                  clearLabel={t("clearProfile")}
                  disabled={disabled || !inventory}
                  emptyMessage={t("noMatchingOptions")}
                  onValueChange={(uuid) =>
                    setProfile(requirement.bundleId, uuid)
                  }
                  options={[
                    ...(selected && !selectedAvailable
                      ? [
                          {
                            value: selected,
                            label: `${selected} · ${t("savedValueUnavailable")}`,
                          },
                        ]
                      : []),
                    ...profiles.map((profile) => ({
                      value: profile.uuid,
                      label: profileLabels.get(profile.uuid) ?? profile.name,
                      description: candidateIds.has(profile.uuid)
                        ? undefined
                        : t("profileMayNotMatch"),
                      keywords: [profile.bundleId, profile.teamId].join(" "),
                    })),
                  ]}
                  placeholder={t("selectProfile")}
                  searchPlaceholder={t("searchProfiles")}
                  showSelectedDetails
                  value={selected}
                />
                {checkArchiveProfiles &&
                  !deferMacProfiles &&
                  inventory &&
                  !selected && (
                    <p className="mt-1 text-xs text-destructive">
                      {!candidates.length
                        ? t("noMatchingProfiles")
                        : candidates.length > 1
                          ? t("multipleMatchingProfiles")
                          : t("profileUnassigned")}
                    </p>
                  )}
              </div>
            );
          })}
        </div>
      )}
      {platform !== "MACOS" && platform !== "MAC_CATALYST" && (
        <div className="space-y-2">
          <Label>{t("thinning")}</Label>
          <Input
            disabled={disabled}
            onChange={(event) => update("thinning", event.target.value || null)}
            placeholder="<none> / <thin-for-all-variants>"
            value={value.thinning ?? ""}
          />
        </div>
      )}
      <div className="space-y-2">
        <Label>{t("iCloudEnvironment")}</Label>
        <Select
          disabled={disabled}
          onValueChange={(next) =>
            update(
              "iCloudContainerEnvironment",
              next === "NONE" ? null : (next as "Development" | "Production"),
            )
          }
          value={value.iCloudContainerEnvironment ?? "NONE"}
        >
          <SelectTrigger>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="NONE">—</SelectItem>
            <SelectItem value="Development">Development</SelectItem>
            <SelectItem value="Production">Production</SelectItem>
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-2 sm:col-span-2">
        <Label>{t("distributionBundleIdentifier")}</Label>
        <Input
          disabled={disabled}
          onChange={(event) =>
            update("distributionBundleIdentifier", event.target.value || null)
          }
          value={value.distributionBundleIdentifier ?? ""}
        />
      </div>
      {(
        [
          ["uploadSymbols", "uploadSymbols"],
          ["manageAppVersionAndBuildNumber", "manageBuildNumber"],
          ["testFlightInternalTestingOnly", "internalTestFlightOnly"],
          ["stripSwiftSymbols", "stripSwiftSymbols"],
        ] as const
      ).map(([key, label]) => (
        <label className="flex items-center gap-2 text-sm" key={key}>
          <Checkbox
            checked={value[key]}
            disabled={disabled}
            onCheckedChange={(checked) => update(key, Boolean(checked))}
          />
          {t(label)}
        </label>
      ))}
      <p className="text-xs text-muted-foreground sm:col-span-2">
        {t("localExportOnly")}
      </p>
    </div>
  );
}
