import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import { locales } from "@/i18n/routing";
import { GET } from "./.well-known/apple-app-site-association/route";

type Component = {
  "/"?: string;
  "?"?: string | Record<string, string>;
  "#"?: string;
  exclude?: boolean;
};

// Exercise the ordered AASA components using the small subset of Apple's
// pattern syntax emitted by the route. In particular, '*' may cross '/'.
function matches(pattern: string, input: string) {
  return new RegExp(
    `^${pattern.replaceAll("?", ".").replaceAll("*", ".*")}$`,
  ).test(input);
}

function handles(components: Component[], path: string) {
  const url = new URL(path, "https://control.example.com");
  const match = components.find((rule) => {
    if (rule["/"] && !matches(rule["/"], url.pathname)) return false;
    if (rule["#"] && !matches(rule["#"], url.hash.slice(1))) return false;
    const query = rule["?"];
    if (!query) return true;
    if (typeof query === "string") return matches(query, url.search.slice(1));
    return Object.entries(query).every(([key, pattern]) =>
      matches(pattern, url.searchParams.get(key) ?? ""),
    );
  });
  return Boolean(match && !match.exclude);
}

const webOnly = new Set([
  "/ai/drafts/new",
  "/ai/skills/groups",
  "/ai/skills/groups/[groupId]",
  "/ai/skills/sync/[runId]",
  "/dashboard/builds/[buildId]/coverage",
  "/dashboard/commands/[commandId]/edit",
  "/dashboard/commands/new",
  "/dashboard/workflows/[workflowId]/edit",
  "/dashboard/workflows/new",
  "/debugging/crashes/dsyms",
  "/debugging/sse/[endpointId]/mocks",
  "/debugging/sse/breakpoints",
  "/debugging/sse/history",
  "/debugging/sse/history/[requestId]",
  "/debugging/sse/new",
  "/debugging/sse/storage",
  "/github/cache/entries/[id]",
  "/jira/cache/tickets/[issueKey]",
  "/profile",
  "/system/devices/enroll",
]);

describe("Apple app site association", () => {
  test("serves public JSON with the same signed app identity for Handoff and universal links", async () => {
    const response = GET();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(response.headers.has("location")).toBe(false);
    expect(response.headers.has("set-cookie")).toBe(false);
    const json = await response.text();
    expect(Buffer.byteLength(json)).toBeLessThan(128 * 1024);
    const apps = ["B88BRQ88KH.com.bludesign.aidevelopmentenvironment"];
    expect(JSON.parse(json)).toEqual({
      activitycontinuation: { apps },
      applinks: { details: [{ appIDs: apps, components: expect.any(Array) }] },
    });
  });

  test.each(["", ...locales.map((locale) => `/${locale}`)])(
    "only claims restorable pages under %s",
    async (prefix) => {
      const { components } = (await GET().json()).applinks.details[0];
      const dashboard = join(import.meta.dirname, "[locale]", "(dashboard)");
      const pages = readdirSync(dashboard, {
        recursive: true,
        encoding: "utf8",
      })
        .filter((file) => file.endsWith("/page.tsx"))
        .map((file) => `/${file.slice(0, -"/page.tsx".length)}`);
      expect(pages.filter((page) => !webOnly.has(page))).toHaveLength(73);
      expect(handles(components, prefix || "/")).toBe(true);
      for (const page of pages) {
        const path = prefix + page.replace(/\[[^\]]+\]/g, "42");
        expect(handles(components, path), path).toBe(!webOnly.has(page));
      }
    },
  );

  test.each([
    ["/fr/github/pull-requests/org/repo.ios/2", true],
    ["/de/gitlab/merge-requests/acme%2Fmobile/42", true],
    ["/dashboard/worktrees?changes=dirty&branches=all", true],
    ["/dashboard/worktrees?changes=dirty", true],
    ["/dashboard/worktrees?branches=non-default", true],
    ["/dashboard/worktrees?changes=dirty&branches=all&extra=1", false],
    ["/es/dashboard/worktrees?branches=non-default&changes=all", true],
    ["/en/gitlab/comments?project=a%2Fb&iid=12&discussion=abc", true],
    ["/gitlab/comments?project=1&iid=12", false],
    ["/gitlab/comments?project=1&iid=12&discussion=2&extra=1", false],
    ["/dashboard/worktrees?changes=clean", false],
    ["/fr/dashboard/builds/1?token=private", false],
    ["/dashboard/apps/1/edit", false],
    ["/en/dashboard/workflows/runs/1/edit", false],
    ["/en/github/pull-requests/a/repo/12/comment", false],
    ["/it/dashboard/builds", false],
    ["/api/ios/enrollment/start", false],
    ["/api/auth/callback", false],
    ["/fr/sign-in", false],
    ["/en/register", false],
    ["/mcp/consent", false],
    ["/en/dashboard/action-center#web", false],
  ])("matches %s", async (path, expected) => {
    const { components } = (await GET().json()).applinks.details[0];
    expect(handles(components, path)).toBe(expected);
  });
});
