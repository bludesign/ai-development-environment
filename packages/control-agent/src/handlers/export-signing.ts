import {
  EXPORT_METHOD_PROFILE_TYPES,
  appGroupsRequiringProfile,
  archiveProfileRequired,
  buildXcodePlatform,
  inferMacAppGroupTeam,
  profileCoversBundle,
  signingProfileIssues,
  type ArchiveBundle,
  type BuildExportSettings,
  type BuildPlatform,
  type BuildSigningInspection,
  type SigningProfile,
} from "@ai-development-environment/agent-contract/builds";

export function needsExportProfiles(settings: BuildExportSettings): boolean {
  return (
    settings.signingStyle === "MANUAL" &&
    settings.method !== "DEVELOPER_ID" &&
    EXPORT_METHOD_PROFILE_TYPES[settings.method] !== null
  );
}

function bundleLabel(bundle: ArchiveBundle) {
  return `${bundle.name} (${bundle.bundleId})`;
}

function exportBundles(bundles: ArchiveBundle[], focus: string | null) {
  if (!bundles.length)
    throw new Error("No signable bundles found in the archive.");
  if (!focus) return bundles;
  const root = bundles.find((bundle) => bundle.bundleId === focus);
  if (!root)
    throw new Error(
      `Distribution bundle ${focus} is missing from the archive.`,
    );
  return bundles.filter(
    (bundle) =>
      bundle === root ||
      bundle.relativePath.startsWith(`${root.relativePath}/`),
  );
}

/** Xcode accepts either a bundle ID or a path relative to Products. */
function requestedProfile(
  bundle: ArchiveBundle,
  mappings: Record<string, string>,
) {
  const path = bundle.relativePath.replace(/^Products\//, "");
  const keys = [bundle.bundleId, path].filter((key) =>
    Object.hasOwn(mappings, key),
  );
  if (keys.length > 1 && mappings[keys[0]] !== mappings[keys[1]]) {
    throw new Error(
      `Conflicting provisioning profiles for ${bundleLabel(bundle)}. Specify its bundle ID or its path once.`,
    );
  }
  return keys;
}

/** A profile name can describe several locally installed UUIDs. Match a pinned
 * UUID before considering names and never replace an incompatible selection. */
function profileCandidates(
  bundle: ArchiveBundle,
  requested: string | undefined,
  settings: BuildExportSettings,
  platform: BuildPlatform,
  profiles: SigningProfile[],
  identities: Set<string>,
) {
  const exact =
    requested &&
    profiles.find((p) => p.uuid.toLowerCase() === requested.toLowerCase());
  const possible = exact
    ? [exact]
    : profiles.filter((p) =>
        requested
          ? p.name === requested
          : profileCoversBundle(p.bundleId, bundle.bundleId),
      );
  const rejected = new Set<string>();
  const target =
    bundle.platform ?? buildXcodePlatform(platform, "PHYSICAL_DEVICE");
  const matches = possible.flatMap((profile) => {
    const issues = signingProfileIssues(
      profile,
      bundle,
      settings.method,
      settings.teamId,
      platform,
    );
    if (!profile.teamId) issues.push("unknown team");
    if (!profile.platforms.length) issues.push("unknown platform");
    if (!profile.expiresAt || !Number.isFinite(Date.parse(profile.expiresAt)))
      issues.push("unknown expiration date");
    if (
      !profile.appGroups &&
      appGroupsRequiringProfile(bundle.appGroups ?? [], target, profile.teamId)
        .length
    )
      issues.push("unknown App Groups");
    const certificates = profile.certificateSha1s
      .map((sha1) => sha1.toUpperCase())
      .filter((sha1) => identities.has(sha1));
    if (!certificates.length)
      issues.push(
        "no compatible installed signing certificate with a private key",
      );
    if (issues.length) {
      for (const issue of issues) rejected.add(issue);
      return [];
    }
    // A development certificate's common name can end in a personal ID.
    // The profile's certificate fingerprints determine which keys are valid.
    return [
      {
        profile,
        signers: certificates.map((sha1) => `${profile.teamId}:${sha1}`),
      },
    ];
  });
  if (!matches.length) {
    const requiredGroups = appGroupsRequiringProfile(
      bundle.appGroups ?? [],
      target,
      settings.teamId,
    );
    const groups = requiredGroups.length
      ? ` with App Groups ${requiredGroups.join(", ")}`
      : "";
    const reason = possible.length
      ? [...rejected].join(", ")
      : "not installed on this agent";
    const selection = requested
      ? `Selected profile ${requested}`
      : "Matching profiles";
    throw new Error(
      `No compatible provisioning profile for ${bundleLabel(bundle)}. ${selection} (${reason}). Select or install a ${EXPORT_METHOD_PROFILE_TYPES[settings.method]} profile${groups}.`,
    );
  }
  return matches;
}

function commonSigners(rows: { matches: { signers: string[] }[] }[]) {
  const common = new Set(rows[0].matches.flatMap(({ signers }) => signers));
  for (const { matches } of rows.slice(1)) {
    const accepted = new Set(matches.flatMap(({ signers }) => signers));
    for (const signer of common)
      if (!accepted.has(signer)) common.delete(signer);
  }
  return common;
}

// Xcode's automatic selectors can differ from the common-name prefixes
// reported by security find-identity for platform-specific certificates.
const certificatePrefixes = new Map([
  ["iOS Developer", "iPhone Developer"],
  ["iOS Distribution", "iPhone Distribution"],
  ["Mac App Distribution", "3rd Party Mac Developer Application"],
]);

/** Complete a manual export against the archive and this Mac's current
 * inventory, leaving the configuration and historical snapshots untouched. */
export function resolveExportSigning(
  settings: BuildExportSettings,
  platform: BuildPlatform,
  inspection: BuildSigningInspection,
): BuildExportSettings {
  if (!needsExportProfiles(settings)) return settings;
  const bundles = exportBundles(
    inspection.bundles,
    settings.distributionBundleIdentifier,
  );
  if (
    !settings.teamId &&
    platform === "MACOS" &&
    settings.method === "APP_STORE_CONNECT"
  ) {
    const teamId = inferMacAppGroupTeam(bundles, inspection);
    if (teamId) settings = { ...settings, teamId };
  }
  const certificate = settings.signingCertificate;
  const prefix = certificate && certificatePrefixes.get(certificate);
  const identities = new Set(
    inspection.identities
      .filter(
        ({ name, sha1 }) =>
          !certificate ||
          sha1.toUpperCase() === certificate.toUpperCase() ||
          name === certificate ||
          name.startsWith(`${certificate}:`) ||
          (prefix && name.startsWith(`${prefix}:`)),
      )
      .map(({ sha1 }) => sha1.toUpperCase()),
  );
  if (!identities.size) {
    throw new Error(
      `No valid signing identity${certificate ? ` matching ${certificate}` : ""} for ${bundleLabel(bundles[0])}. Install the certificate and its private key on the build agent.`,
    );
  }

  const rows = bundles.flatMap((bundle) => {
    const keys = requestedProfile(bundle, settings.provisioningProfiles);
    // A saved mapping must still be validated even for an optional Mac helper.
    if (!keys.length && !archiveProfileRequired(bundle, platform, settings))
      return [];
    const requested = keys.length
      ? settings.provisioningProfiles[keys[0]]
      : undefined;
    const matches = profileCandidates(
      bundle,
      requested,
      settings,
      platform,
      inspection.profiles,
      identities,
    );
    return [{ bundle, keys, matches }];
  });
  if (!rows.length) return settings;

  // One team and one identity must sign every product. Check this across the
  // whole archive before choosing defaults, regardless of traversal order.
  const common = commonSigners(rows);
  if (!common.size) {
    throw new Error(
      `No common team and signing certificate for ${rows.map(({ bundle }) => bundleLabel(bundle)).join(", ")}. Select profiles that accept the same installed signing identity.`,
    );
  }
  // Apply embedded preferences together. Resolving them greedily would make
  // a conflict between two embedded profiles depend on directory order.
  const preferred = rows.map(({ bundle, keys, matches }) => {
    const embedded =
      !keys.length &&
      matches.find(
        ({ profile, signers }) =>
          profile.uuid === bundle.embeddedProfileUuid &&
          signers.some((signer) => common.has(signer)),
      );
    return { bundle, keys, matches: embedded ? [embedded] : matches };
  });
  const signers = commonSigners(preferred);
  if (!signers.size) {
    throw new Error(
      `Conflicting embedded profiles for ${rows.map(({ bundle }) => bundleLabel(bundle)).join(", ")}. Select profiles with a common team and signing certificate.`,
    );
  }
  const mappings = new Map(Object.entries(settings.provisioningProfiles));
  for (const { bundle, keys, matches } of preferred) {
    const compatible = matches.filter((match) =>
      match.signers.some((signer) => signers.has(signer)),
    );
    if (compatible.length !== 1) {
      throw new Error(
        `Multiple compatible provisioning profiles for ${bundleLabel(bundle)}. Select a specific profile UUID in export settings.`,
      );
    }
    const { profile } = compatible[0];
    if (
      !keys.length &&
      mappings.has(bundle.bundleId) &&
      mappings.get(bundle.bundleId) !== profile.uuid
    ) {
      throw new Error(
        `Multiple bundles share ${bundle.bundleId}. Map their provisioning profiles by path relative to Products.`,
      );
    }
    for (const key of keys.length ? keys : [bundle.bundleId])
      mappings.set(key, profile.uuid);
  }
  const [teamId, sha1] = [...signers].sort()[0].split(":");
  return {
    ...settings,
    teamId: settings.teamId ?? teamId,
    // A broad selector could otherwise choose a newer key excluded by one profile.
    signingCertificate: identities.size > signers.size ? sha1 : certificate,
    provisioningProfiles: Object.fromEntries(mappings),
  };
}
