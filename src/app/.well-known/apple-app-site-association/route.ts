import { locales } from "@/i18n/routing";

const appID = "B88BRQ88KH.com.bludesign.aidevelopmentenvironment";

// Only pages that AI Dev can restore from saved identifiers belong here.
// Keep the route list in sync with AppRoute and the native web link parser.
const destinations = [
  "/dashboard/action-center",
  "/dashboard/agents",
  "/dashboard/apps",
  "/dashboard/builds",
  "/dashboard/changes",
  "/dashboard/codebases",
  "/dashboard/commands",
  "/dashboard/notifications",
  "/dashboard/workflows",
  "/dashboard/worktrees",
  "/ai/costs",
  "/ai/drafts",
  "/ai/plans",
  "/ai/sessions",
  "/ai/skills",
  "/ai/usage",
  "/debugging/analytics-events",
  "/debugging/console-logs",
  "/debugging/crashes",
  "/debugging/push-notifications",
  "/debugging/sse",
  "/debugging/unified-events",
  "/github/actions",
  "/github/actions-cache",
  "/github/cache",
  "/github/comments",
  "/github/pull-requests",
  "/github/webhooks",
  "/gitlab/cache",
  "/gitlab/comments",
  "/gitlab/merge-requests",
  "/gitlab/pipelines",
  "/gitlab/webhooks",
  "/jira/cache",
  "/jira/tickets",
  "/jira/webhooks",
  "/system/api-keys",
  "/system/build-data",
  "/system/connected-applications",
  "/system/credentials",
  "/system/devices",
  "/system/polling",
  "/system/prepare",
  "/system/provisioning-profiles",
  "/system/settings",
  "/system/simulators",
  "/system/status",
  "/system/tailscale",
  "/system/tools",
  "/system/users",
];

// AASA uses first-match wins. Match nested details before their parent
// wildcards, and keep reserved page names out of the identifier positions.
const details = [
  "/dashboard/agents/?*",
  "/dashboard/apps/?*",
  "/dashboard/builds/configurations/?*",
  "/dashboard/builds/?*",
  "/dashboard/codebases/repositories/?*",
  "/dashboard/codebases/?*",
  "/dashboard/commands/runs/?*",
  "/dashboard/jobs/?*",
  "/dashboard/workflows/runs/?*",
  "/dashboard/workflows/?*",
  "/dashboard/worktrees/?*",
  "/ai/plans/?*",
  "/ai/sessions/?*",
  "/ai/skills/?*",
  "/debugging/crashes/dsyms/?*",
  "/debugging/crashes/?*",
  "/debugging/sse/?*",
  "/github/pull-requests/?*/?*/?*",
  "/gitlab/merge-requests/?*/?*",
  "/jira/tickets/?*",
  "/system/devices/?*",
  "/system/provisioning-profiles/?*",
  "/system/simulators/?*/?*",
];

const reserved = [
  "/dashboard/builds/configurations",
  "/dashboard/codebases/repositories",
  "/dashboard/workflows/new",
  "/dashboard/workflows/runs",
  "/ai/skills/groups",
  "/ai/skills/sync",
  "/debugging/crashes/dsyms",
  "/debugging/sse/breakpoints",
  "/debugging/sse/history",
  "/debugging/sse/new",
  "/debugging/sse/storage",
  "/system/devices/enroll",
];

const prefixes = ["", ...locales.map((locale) => `/${locale}`)];
const components = [
  { "#": "?*", exclude: true },
  // Query dictionaries accept extra items. Keep the allowed selections exact.
  { "?": "*&*&*&*", exclude: true },
  ...prefixes.flatMap((prefix) => [
    { "/": `${prefix}/dashboard/worktrees`, "?": "*&*&*", exclude: true },
    { "/": `${prefix}/dashboard/worktrees`, "?": "changes=dirty" },
    { "/": `${prefix}/dashboard/worktrees`, "?": "branches=non-default" },
    {
      "/": `${prefix}/dashboard/worktrees`,
      "?": { changes: "dirty", branches: "all" },
    },
    {
      "/": `${prefix}/dashboard/worktrees`,
      "?": { changes: "all", branches: "non-default" },
    },
    {
      "/": `${prefix}/gitlab/comments`,
      "?": { project: "?*", iid: "?*", discussion: "?*" },
    },
  ]),
  // Leave links with other filters or browser-only state in the browser.
  { "?": "?*", exclude: true },
  ...prefixes.flatMap((prefix) => [
    { "/": prefix || "/" },
    ...(prefix ? [{ "/": `${prefix}/` }] : []),
    ...destinations.map((path) => ({ "/": prefix + path })),
    ...reserved.map((path) => ({ "/": prefix + path, exclude: true })),
    // A '*' can include slashes. Reject extra segments (editors, coverage,
    // mocks, etc.) before allowing the detail page itself.
    ...details.flatMap((path) => [
      { "/": `${prefix}${path}/*`, exclude: true },
      { "/": prefix + path },
    ]),
  ]),
];

// This exact route takes precedence over the sibling MCP discovery catch-all.
// It must remain public even when MCP is disabled or the browser is signed out.
export function GET() {
  return Response.json(
    {
      activitycontinuation: { apps: [appID] },
      applinks: { details: [{ appIDs: [appID], components }] },
    },
    { headers: { "Cache-Control": "public, max-age=3600" } },
  );
}
