import { getPrismaClient } from "@/data/prisma-client";
import type { ServerServices } from "@/services/server-services";
import { parts, type EntityRequest } from "./contract";

export const inventoryKinds = {
  "build-configuration": "BUILD_CONFIGURATION",
  crash: "CRASH",
  dsym: "DSYM",
  "sse-endpoint": "SSE_ENDPOINT",
  device: "DEVICE",
  "signing-profile": "SIGNING_PROFILE",
  "signing-certificate": "SIGNING_CERTIFICATE",
  "signing-operation": "SIGNING_OPERATION",
  "skill-installation": "SKILL_INSTALLATION",
  "actions-cache-entry": "ACTIONS_CACHE_ENTRY",
} as const;

type Kind = keyof typeof inventoryKinds;
type InventoryItem = {
  prefix: Kind;
  id: string;
  title: string;
  href: string;
  status?: string;
  date: Date;
};

// These details are useful for explicit navigation. Never offer this inventory
// as general suggestions or project names, file paths, device identifiers,
// server tokens, signing material or diagnostic payloads from private records.
export async function inventory(
  input: EntityRequest,
  want: (kind: Kind) => boolean,
  services: ServerServices,
): Promise<InventoryItem[]> {
  const { keys, query, status, limit } = input;
  const result: InventoryItem[] = [];
  if (!keys && !input.kind?.trim()) return result;
  const db = await getPrismaClient();
  const ids = (kind: Kind) =>
    keys
      ?.filter((key) => key.startsWith(kind + ":"))
      .map((key) => parts(key, kind)[0]);
  const where = (kind: Kind) => (keys ? { id: { in: ids(kind) } } : {});
  const take = keys || query || status ? 100 : (limit ?? 20);
  const page = { take, orderBy: { updatedAt: "desc" as const } };
  const base = { id: true, updatedAt: true } as const;
  const label = (type: string, id: string) => type + " · " + id.slice(0, 8);
  const name = (value: string, type: string, id: string) =>
    /^[\p{L}\p{N} _.-]{1,100}$/u.test(value) ? value : label(type, id);
  const enc = encodeURIComponent;
  if (want("build-configuration")) {
    for (const row of await db.buildConfiguration.findMany({
      ...page,
      where: where("build-configuration"),
      select: { ...base, name: true },
    }))
      result.push({
        prefix: "build-configuration",
        id: row.id,
        title: name(row.name, "Build configuration", row.id),
        href: "/dashboard/builds/configurations/" + enc(row.id),
        date: row.updatedAt,
      });
  }
  if (want("crash")) {
    for (const row of await db.crashReport.findMany({
      ...page,
      where: where("crash"),
      select: { ...base, status: true },
    }))
      result.push({
        prefix: "crash",
        id: row.id,
        title: label("Crash", row.id),
        href: "/debugging/crashes/" + enc(row.id),
        status: row.status,
        date: row.updatedAt,
      });
  }
  if (want("dsym")) {
    for (const row of await db.dsym.findMany({
      take,
      orderBy: { createdAt: "desc" },
      where: where("dsym"),
      select: { id: true, createdAt: true },
    }))
      result.push({
        prefix: "dsym",
        id: row.id,
        title: label("dSYM", row.id),
        href: "/debugging/crashes/dsyms/" + enc(row.id),
        date: row.createdAt,
      });
  }
  if (want("sse-endpoint")) {
    for (const row of await db.sseEndpoint.findMany({
      ...page,
      where: where("sse-endpoint"),
      select: { ...base, mode: true },
    }))
      result.push({
        prefix: "sse-endpoint",
        id: row.id,
        title: label("SSE endpoint", row.id),
        href: "/debugging/sse/" + enc(row.id),
        status: row.mode,
        date: row.updatedAt,
      });
  }
  if (want("device")) {
    for (const row of await db.iosDevice.findMany({
      ...page,
      where: where("device"),
      select: { ...base, status: true },
    }))
      result.push({
        prefix: "device",
        id: row.id,
        title: label("Device", row.id),
        href: "/system/devices/" + enc(row.id),
        status: row.status,
        date: row.updatedAt,
      });
  }
  if (want("skill-installation")) {
    for (const row of await db.skillInstallation.findMany({
      ...page,
      where: { ...where("skill-installation"), present: true },
      select: { ...base, skillName: true },
    }))
      result.push({
        prefix: "skill-installation",
        id: row.id,
        title: name(row.skillName, "Skill installation", row.id),
        href: "/ai/skills",
        date: row.updatedAt,
      });
  }
  if (want("signing-operation")) {
    for (const row of await db.signingOperation.findMany({
      ...page,
      where: where("signing-operation"),
      select: { ...base, status: true },
    }))
      result.push({
        prefix: "signing-operation",
        id: row.id,
        title: label("Signing operation", row.id),
        href: "/system/provisioning-profiles",
        status: row.status,
        date: row.updatedAt,
      });
  }
  // Use the same grouped public asset IDs as the signing inventory. Never
  // fetch hardware IDs, private-key availability, names or agent locations.
  if (want("signing-profile")) {
    const requested = ids("signing-profile")?.flatMap((id) => {
      const [uuid, contentHash, ...extra] = id.split(":");
      return uuid && contentHash && !extra.length
        ? [{ uuid, contentHash }]
        : [];
    });
    for (const row of await db.signingProfileAsset.findMany({
      take,
      orderBy: { observedAt: "desc" },
      distinct: ["uuid", "contentHash"],
      where: { missingAt: null, ...(requested ? { OR: requested } : {}) },
      select: {
        uuid: true,
        contentHash: true,
        expired: true,
        observedAt: true,
      },
    })) {
      const id = row.uuid + ":" + row.contentHash;
      result.push({
        prefix: "signing-profile",
        id,
        title: label("Provisioning profile", row.uuid),
        href: "/system/provisioning-profiles/" + enc(id),
        status: row.expired ? "EXPIRED" : "CURRENT",
        date: row.observedAt,
      });
    }
  }
  if (want("signing-certificate")) {
    for (const row of await db.signingCertificateAsset.findMany({
      take,
      orderBy: { observedAt: "desc" },
      distinct: ["sha1"],
      where: {
        missingAt: null,
        ...(keys ? { sha1: { in: ids("signing-certificate") } } : {}),
      },
      select: { sha1: true, expired: true, observedAt: true },
    }))
      result.push({
        prefix: "signing-certificate",
        id: row.sha1,
        title: label("Signing certificate", row.sha1),
        href: "/system/provisioning-profiles",
        status: row.expired ? "EXPIRED" : "CURRENT",
        date: row.observedAt,
      });
  }
  if (want("actions-cache-entry")) {
    const api = services.cacheServerService;
    const requested = ids("actions-cache-entry");
    const opaque = (id: string) => /^[\w-]{1,128}$/.test(id);
    // Cache service has no batch-by-ID method. Bound arbitrary remote fan-out.
    const rows =
      requested && requested.length <= 8
        ? await Promise.all(
            [...new Set(requested.filter(opaque))].map((id) =>
              api.getCacheEntry(id),
            ),
          )
        : (await api.listCacheEntries({ itemsPerPage: take })).items;
    for (const row of rows) {
      if (
        !row ||
        !opaque(row.id) ||
        !Number.isFinite(new Date(row.updatedAt).getTime())
      )
        continue;
      result.push({
        prefix: "actions-cache-entry",
        id: row.id,
        title: label("Actions cache entry", row.id),
        href: "/github/actions-cache",
        date: new Date(row.updatedAt),
      });
    }
  }
  return result;
}
