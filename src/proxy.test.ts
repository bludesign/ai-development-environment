import { NextRequest } from "next/server";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { beforeEach, describe, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  intl: vi.fn(() => new Response("intl")),
}));

vi.mock("next-intl/middleware", () => ({
  default: vi.fn(() => mocks.intl),
}));

import proxy, { config } from "@/proxy";
import { returnPathHeader } from "@/lib/auth-return";

function request(path: string, headers?: HeadersInit): NextRequest {
  return new NextRequest(`https://control.example.com${path}`, { headers });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("authentication and locale proxy", () => {
  test.each([
    "/api/auth/config",
    "/api/auth/sign-in/email",
    "/api/public/github/webhook",
    "/api/openapi.json",
    "/api/telemetry/analytics-events",
    "/api/telemetry/console-logs",
    "/api/ios/apns-devices",
    "/api/graphql",
    "/api/mcp",
    "/api/agent/run-attachments/file-1",
    "/api/build-artifact-uploads/upload-1",
    "/api/codebases",
    "/api/tools/catalog",
    "/api/ios/notification-devices",
    "/api/ios/enrollment/start",
    "/api/ios/devices/export.tsv",
    "/api/telemetry/export",
    "/api/sse/history/export",
    "/api/public/crashes",
    "/api/dsyms",
    "/api/dsyms/uploads/upload-1",
    "/api/dsyms/uploads/upload-1/complete",
    "/api/crash-files/reports/crash-1",
    "/api/crash-files/dsyms/dsym-1",
    "/api/agent/dsyms/dsym-1/dwarf",
    "/.well-known/apple-app-site-association",
    "/.well-known/oauth-authorization-server/api/auth",
  ])("leaves API authorization to the route handler for %s", async (path) => {
    const response = await proxy(request(path));
    expect(response.headers.get("x-middleware-next")).toBe("1");
  });

  test("redirects an anonymous dashboard request with a safe return path", async () => {
    const response = await proxy(
      request("/en/dashboard/builds?status=running"),
    );
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      "https://control.example.com/en/sign-in?returnTo=%2Fen%2Fdashboard%2Fbuilds%3Fstatus%3Drunning",
    );
  });

  test("keeps localized sign-in and registration pages public", async () => {
    await expect(proxy(request("/en/sign-in"))).resolves.toHaveProperty(
      "status",
      200,
    );
    await expect(proxy(request("/fr/register"))).resolves.toHaveProperty(
      "status",
      200,
    );
    expect(mocks.intl).toHaveBeenCalledTimes(2);
  });

  test("lets auth pages validate an optimistic session cookie", async () => {
    const response = await proxy(
      request("/en/sign-in", {
        cookie: "better-auth.session_token=session-token",
      }),
    );
    expect(response.status).toBe(200);
    expect(mocks.intl).toHaveBeenCalledOnce();
  });

  test("forwards the original local selection for session validation", async () => {
    const path =
      "/fr/gitlab/comments?project=acme%2Fmobile&iid=42&discussion=abc";
    const incoming = request(path, {
      cookie: "better-auth.session_token=revoked-token",
      [returnPathHeader]: "/untrusted",
    });
    await proxy(incoming);
    expect(mocks.intl).toHaveBeenCalledWith(incoming);
    expect(incoming.headers.get(returnPathHeader)).toBe(path);
  });

  test.each([
    "/graphql",
    "/api/auth/config",
    "/_next/static/chunk.js",
    "/sw.js",
    "/.well-known/apple-app-site-association",
    "/.well-known/oauth-protected-resource/api/mcp",
  ])("leaves infrastructure and assets outside the matcher, %s", (url) => {
    expect(unstable_doesMiddlewareMatch({ config, nextConfig: {}, url })).toBe(
      false,
    );
  });

  test.each([
    "/en/dashboard/worktrees",
    "/github/pull-requests/org/app.ios/12",
    "/de/github/pull-requests/org/app.ios/12",
    "/fr/gitlab/merge-requests/group%2Fproject.app/2",
    "/es/system/simulators/agent/android%3APixel.9",
  ])("preserves a dashboard deep link through sign-in, %s", async (url) => {
    expect(unstable_doesMiddlewareMatch({ config, nextConfig: {}, url })).toBe(
      true,
    );
    const response = await proxy(request(url));
    expect(response.status).toBe(307);
    expect(
      new URL(response.headers.get("location")!).searchParams.get("returnTo"),
    ).toBe(url);
  });
});
