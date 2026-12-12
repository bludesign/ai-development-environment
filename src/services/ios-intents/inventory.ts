import { getPrismaClient } from "@/data/prisma-client";
import { mapIntegrationRequests } from "@/services/integration-request";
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

export type PageLoader<T> = (page: {
  skip: number;
  take: number;
}) => Promise<T[]>;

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
export async function* inventory(
  input: EntityRequest,
  want: (kind: Kind) => boolean,
  services: ServerServices,
  rows: <T>(load: PageLoader<T>) => AsyncIterable<T>,
  states: ReadonlySet<string>,
): AsyncGenerator<InventoryItem> {
  const { keys, query, limit } = input;
  if (!keys && !input.kind?.trim()) return;
  const db = await getPrismaClient();
  const ids = (kind: Kind) =>
    keys
      ?.filter((key) => key.startsWith(kind + ":"))
      .map((key) => parts(key, kind)[0]);
  const where = (kind: Kind) => (keys ? { id: { in: ids(kind) } } : {});
  const newest = [{ updatedAt: "desc" as const }, { id: "asc" as const }];
  const base = { id: true, updatedAt: true } as const;
  const label = (type: string, id: string) => type + " · " + id.slice(0, 8);
  const name = (value: string, type: string, id: string) =>
    /^[\p{L}\p{N} _.-]{1,100}$/u.test(value) ? value : label(type, id);
  const enc = encodeURIComponent;
  if (!states.size && want("build-configuration")) {
    for await (const row of rows((page) =>
      db.buildConfiguration.findMany({
        ...page,
        orderBy: newest,
        where: where("build-configuration"),
        select: { ...base, name: true },
      }),
    ))
      yield {
        prefix: "build-configuration",
        id: row.id,
        title: name(row.name, "Build configuration", row.id),
        href: "/dashboard/builds/configurations/" + enc(row.id),
        date: row.updatedAt,
      };
  }
  if (want("crash")) {
    for await (const row of rows((page) =>
      db.crashReport.findMany({
        ...page,
        orderBy: newest,
        where: where("crash"),
        select: { ...base, status: true },
      }),
    ))
      yield {
        prefix: "crash",
        id: row.id,
        title: label("Crash", row.id),
        href: "/debugging/crashes/" + enc(row.id),
        status: row.status,
        date: row.updatedAt,
      };
  }
  if (!states.size && want("dsym")) {
    for await (const row of rows((page) =>
      db.dsym.findMany({
        ...page,
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
        where: where("dsym"),
        select: { id: true, createdAt: true },
      }),
    ))
      yield {
        prefix: "dsym",
        id: row.id,
        title: label("dSYM", row.id),
        href: "/debugging/crashes/dsyms/" + enc(row.id),
        date: row.createdAt,
      };
  }
  if (want("sse-endpoint")) {
    for await (const row of rows((page) =>
      db.sseEndpoint.findMany({
        ...page,
        orderBy: newest,
        where: where("sse-endpoint"),
        select: { ...base, mode: true },
      }),
    ))
      yield {
        prefix: "sse-endpoint",
        id: row.id,
        title: label("SSE endpoint", row.id),
        href: "/debugging/sse/" + enc(row.id),
        status: row.mode,
        date: row.updatedAt,
      };
  }
  if (want("device")) {
    for await (const row of rows((page) =>
      db.iosDevice.findMany({
        ...page,
        orderBy: newest,
        where: where("device"),
        select: { ...base, status: true },
      }),
    ))
      yield {
        prefix: "device",
        id: row.id,
        title: label("Device", row.id),
        href: "/system/devices/" + enc(row.id),
        status: row.status,
        date: row.updatedAt,
      };
  }
  if (!states.size && want("skill-installation")) {
    for await (const row of rows((page) =>
      db.skillInstallation.findMany({
        ...page,
        orderBy: newest,
        where: { ...where("skill-installation"), present: true },
        select: { ...base, skillName: true },
      }),
    ))
      yield {
        prefix: "skill-installation",
        id: row.id,
        title: name(row.skillName, "Skill installation", row.id),
        href: "/ai/skills",
        date: row.updatedAt,
      };
  }
  if (want("signing-operation")) {
    for await (const row of rows((page) =>
      db.signingOperation.findMany({
        ...page,
        orderBy: newest,
        where: where("signing-operation"),
        select: { ...base, status: true },
      }),
    ))
      yield {
        prefix: "signing-operation",
        id: row.id,
        title: label("Signing operation", row.id),
        href: "/system/provisioning-profiles",
        status: row.status,
        date: row.updatedAt,
      };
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
    for await (const row of rows((page) =>
      db.signingProfileAsset.findMany({
        ...page,
        orderBy: [{ observedAt: "desc" }, { id: "asc" }],
        distinct: ["uuid", "contentHash"],
        where: { missingAt: null, ...(requested ? { OR: requested } : {}) },
        select: {
          uuid: true,
          contentHash: true,
          expired: true,
          observedAt: true,
        },
      }),
    )) {
      const id = row.uuid + ":" + row.contentHash;
      yield {
        prefix: "signing-profile",
        id,
        title: label("Provisioning profile", row.uuid),
        href: "/system/provisioning-profiles/" + enc(id),
        status: row.expired ? "EXPIRED" : "CURRENT",
        date: row.observedAt,
      };
    }
  }
  if (want("signing-certificate")) {
    for await (const row of rows((page) =>
      db.signingCertificateAsset.findMany({
        ...page,
        orderBy: [{ observedAt: "desc" }, { id: "asc" }],
        distinct: ["sha1"],
        where: {
          missingAt: null,
          ...(keys ? { sha1: { in: ids("signing-certificate") } } : {}),
        },
        select: { sha1: true, expired: true, observedAt: true },
      }),
    ))
      yield {
        prefix: "signing-certificate",
        id: row.sha1,
        title: label("Signing certificate", row.sha1),
        href: "/system/provisioning-profiles",
        status: row.expired ? "EXPIRED" : "CURRENT",
        date: row.observedAt,
      };
  }
  if (!states.size && want("actions-cache-entry")) {
    const api = services.cacheServerService;
    const requested = ids("actions-cache-entry");
    const opaque = (id: string) => /^[\w-]{1,128}$/.test(id);
    // Cache service has no batch-by-ID method. Bound arbitrary remote fan-out.
    const entries = requested
      ? await mapIntegrationRequests(
          [...new Set(requested.filter(opaque))],
          (id) => api.getCacheEntry(id),
        )
      : (
          await api.listCacheEntries({
            itemsPerPage: query ? 100 : (limit ?? 20),
          })
        ).items;
    for (const row of entries) {
      if (
        !row ||
        !opaque(row.id) ||
        !Number.isFinite(new Date(row.updatedAt).getTime())
      )
        continue;
      yield {
        prefix: "actions-cache-entry",
        id: row.id,
        title: label("Actions cache entry", row.id),
        href: "/github/actions-cache",
        date: new Date(row.updatedAt),
      };
    }
  }
}
