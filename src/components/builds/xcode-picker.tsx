"use client";

import {
  parseXcodeDeveloperDir,
  type XcodeIdentity,
  type XcodeInstallation,
} from "@ai-development-environment/agent-contract/builds";
import { useTranslations } from "next-intl";
import { useEffect, useId, useState } from "react";

import { SearchableSelect } from "@/components/common/searchable-select";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Spinner } from "@/components/ui/spinner";
import { createClientId } from "@/lib/browser-utils";
import { controlPlaneRequest } from "@/lib/control-plane-client";

// An absent override inherits. An explicit null always selects the agent default.
export type XcodeChoice = string | null | undefined;

export function xcodeChoice(
  settings?: Record<string, unknown> | null,
): XcodeChoice {
  const path = settings?.xcodeDeveloperDir;
  return typeof path === "string" || path === null ? path : undefined;
}

export function withoutXcode(settings?: Record<string, unknown> | null) {
  const editable = { ...settings };
  delete editable.xcodeDeveloperDir;
  return editable;
}

// Undefined here means a path is being edited and cannot be used for inspection yet.
export function resolveXcode(choice: XcodeChoice, inherited?: XcodeChoice) {
  try {
    return parseXcodeDeveloperDir(choice === undefined ? inherited : choice);
  } catch {
    return undefined;
  }
}

export type XcodeCatalog = {
  status: "unsupported" | "loading" | "ready" | "failed";
  entries: XcodeInstallation[];
};

export function useBuildXcodes(
  worktreeId: string,
  supported: boolean,
): XcodeCatalog {
  const [result, setResult] = useState<XcodeCatalog & { worktreeId: string }>();
  useEffect(() => {
    if (!supported) return;
    let disposed = false;
    void controlPlaneRequest<{ discoverBuildXcodes: XcodeInstallation[] }>(
      `mutation DiscoverBuildXcodes($worktreeId: ID!, $requestId: ID!) {
        discoverBuildXcodes(worktreeId: $worktreeId, requestId: $requestId) {
          version buildNumber developerDir isDefault
        }
      }`,
      { worktreeId, requestId: createClientId() },
    ).then(
      ({ discoverBuildXcodes }) => {
        if (!disposed)
          setResult({
            worktreeId,
            status: "ready",
            entries: discoverBuildXcodes,
          });
      },
      () => {
        if (!disposed) setResult({ worktreeId, status: "failed", entries: [] });
      },
    );
    return () => {
      disposed = true;
    };
  }, [worktreeId, supported]);
  if (!supported) return { status: "unsupported", entries: [] };
  return result?.worktreeId === worktreeId
    ? result
    : { status: "loading", entries: [] };
}

/** Manual paths and symlinks may be absent from the canonical inventory. */
export function useTestProductXcode(
  worktreeId: string,
  catalog: XcodeCatalog,
  developerDir: XcodeChoice,
) {
  const listed = catalog.entries.find((entry) =>
    developerDir === null
      ? entry.isDefault
      : entry.developerDir === developerDir,
  );
  const needsLookup =
    developerDir !== undefined &&
    !listed &&
    (catalog.status === "ready" || catalog.status === "failed");
  const [lookup, setLookup] = useState<{
    worktreeId: string;
    developerDir: XcodeChoice;
    xcode?: XcodeIdentity;
    error?: string;
  }>();
  useEffect(() => {
    if (!needsLookup) return;
    let disposed = false;
    void controlPlaneRequest<{ resolveBuildXcode: XcodeIdentity }>(
      `mutation ResolveBuildXcode($worktreeId: ID!, $xcodeDeveloperDir: String) {
        resolveBuildXcode(worktreeId: $worktreeId, xcodeDeveloperDir: $xcodeDeveloperDir) {
          developerDir version buildNumber
        }
      }`,
      { worktreeId, xcodeDeveloperDir: developerDir },
    ).then(
      ({ resolveBuildXcode }) => {
        if (!disposed)
          setLookup({ worktreeId, developerDir, xcode: resolveBuildXcode });
      },
      (error: unknown) => {
        if (!disposed)
          setLookup({
            worktreeId,
            developerDir,
            error: error instanceof Error ? error.message : String(error),
          });
      },
    );
    return () => {
      disposed = true;
    };
  }, [worktreeId, developerDir, needsLookup]);
  const current =
    needsLookup &&
    lookup?.worktreeId === worktreeId &&
    lookup.developerDir === developerDir
      ? lookup
      : undefined;
  return {
    xcode: listed ?? current?.xcode,
    error: current?.error,
    loading:
      developerDir !== undefined &&
      (catalog.status === "loading" || (needsLookup && !current)),
  };
}

function versionLabel(entry: XcodeInstallation) {
  return `Xcode ${entry.version} (${entry.buildNumber})`;
}

export function XcodePicker({
  catalog,
  value,
  onChange,
  inherit,
  inherited,
  disabled,
}: {
  catalog: XcodeCatalog;
  value: XcodeChoice;
  onChange: (value: XcodeChoice) => void;
  inherit?: "shared" | "configuration";
  inherited?: XcodeChoice;
  disabled?: boolean;
}) {
  const t = useTranslations("builds");
  const pathId = useId();
  const { entries, status } = catalog;
  const unsupported = status === "unsupported";
  const agentDefault = entries.find((entry) => entry.isDefault);
  const inheritedInstallation = inherited
    ? entries.find((entry) => entry.developerDir === inherited)
    : agentDefault;
  const effective = resolveXcode(value, inherited);
  const manual =
    typeof value === "string" &&
    !entries.some((entry) => entry.developerDir === value);
  const selection = manual
    ? "manual"
    : value === undefined && inherit
      ? "inherit"
      : (value ?? "default");
  const options = [
    ...(inherit
      ? [
          {
            value: "inherit",
            label: t(
              inherit === "shared" ? "xcodeShared" : "xcodeConfiguration",
            ),
            description: [
              inherited ? null : t("xcodeAgentDefault"),
              inheritedInstallation
                ? versionLabel(inheritedInstallation)
                : null,
            ]
              .filter(Boolean)
              .join(" · "),
            secondaryDescription: inherited || undefined,
            disabled: unsupported && Boolean(inherited),
          },
        ]
      : []),
    {
      value: "default",
      label: t("xcodeAgentDefault"),
      description: agentDefault ? versionLabel(agentDefault) : undefined,
    },
    ...entries.map((entry) => ({
      value: entry.developerDir,
      label: versionLabel(entry),
      description: entry.developerDir,
    })),
    ...(!unsupported || manual
      ? [
          {
            value: "manual",
            label: t("xcodeManual"),
            disabled: unsupported,
          },
        ]
      : []),
  ];
  return (
    <div className="min-w-0 space-y-2">
      <Label>
        {t("xcode")} {status === "loading" && <Spinner />}
      </Label>
      <SearchableSelect
        ariaLabel={t("xcode")}
        disabled={disabled || (unsupported && effective === null)}
        emptyMessage={t("noMatchingOptions")}
        loading={status === "loading"}
        onValueChange={(selected) =>
          onChange(
            selected === "inherit"
              ? undefined
              : selected === "default"
                ? null
                : selected === "manual"
                  ? manual
                    ? value
                    : ""
                  : selected,
          )
        }
        options={options}
        placeholder={t("xcode")}
        searchPlaceholder={t("searchXcodes")}
        showSelectedDetails
        value={selection}
      />
      {manual && (
        <div className="space-y-2">
          <Label htmlFor={pathId}>{t("xcodePath")}</Label>
          <Input
            aria-invalid={effective === undefined}
            autoCapitalize="off"
            autoCorrect="off"
            className="font-mono text-xs"
            disabled={disabled || unsupported}
            id={pathId}
            onChange={(event) => onChange(event.target.value)}
            placeholder="/Applications/Xcode.app/Contents/Developer"
            spellCheck={false}
            value={value}
          />
          {effective === undefined && (
            <p className="text-xs text-destructive">{t("xcodePathInvalid")}</p>
          )}
        </div>
      )}
      {unsupported && (
        <p className="text-xs text-muted-foreground">{t("xcodeUnsupported")}</p>
      )}
      {status === "failed" && (
        <p className="text-xs text-muted-foreground">
          {t("xcodeDiscoveryFailed")}
        </p>
      )}
      {status === "ready" &&
        effective &&
        !entries.some((entry) => entry.developerDir === effective) && (
          <p className="text-xs text-muted-foreground">{t("xcodeNotListed")}</p>
        )}
    </div>
  );
}
