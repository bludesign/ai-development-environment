import { describe, expect, test, vi } from "vitest";

import { returnPathHeader } from "@/lib/auth-return";

const mocks = vi.hoisted(() => ({
  headers: vi.fn(),
  redirect: vi.fn((destination: string) => {
    throw new Error(destination);
  }),
}));

vi.mock("next/headers", () => ({
  headers: mocks.headers,
  cookies: async () => new Map(),
}));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));
vi.mock("@/components/app-shell", () => ({ AppShell: () => null }));
vi.mock("@/services/auth", () => ({
  getAuth: async () => ({ api: { getSession: async () => null } }),
}));

import DashboardLayout from "./layout";

describe("dashboard session restoration", () => {
  test.each([
    [
      "/fr/github/pull-requests/org/app.ios/42",
      "/fr/github/pull-requests/org/app.ios/42",
    ],
    [
      "/fr/gitlab/comments?project=acme%2Fmobile&iid=42&discussion=abc",
      "/fr/gitlab/comments?project=acme%2Fmobile&iid=42&discussion=abc",
    ],
    ["//foreign.example/path", null],
    [undefined, null],
  ])(
    "preserves only a local destination after a stale session, %s",
    async (path, expected) => {
      const headers = new Headers({
        cookie: "better-auth.session_token=expired",
      });
      if (path) headers.set(returnPathHeader, path);
      mocks.headers.mockResolvedValue(headers);

      const target = expected
        ? `/fr/sign-in?${new URLSearchParams({ returnTo: expected })}`
        : "/fr/sign-in";
      await expect(
        DashboardLayout({
          children: null,
          params: Promise.resolve({ locale: "fr" }),
        }),
      ).rejects.toThrow(target);
    },
  );
});
