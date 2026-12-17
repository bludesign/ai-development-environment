import { readFileSync } from "node:fs";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { PrismaClient } from "@/generated/prisma/client";

const getPrismaClient = vi.hoisted(() => vi.fn());
vi.mock("@/data/prisma-client", () => ({ getPrismaClient }));
vi.mock("@/services/auth/auth", () => ({
  getAuth: async () => ({
    api: {
      getSession: async ({ headers }: { headers: Headers }) => {
        const id = headers.get("authorization")?.split(" ")[1];
        return id ? { session: { id }, user: { id: id.split("-")[0] } } : null;
      },
    },
  }),
}));

import { GET, PATCH } from "./route";

const endpoint = "http://localhost/api/preferences/appearance";
let prisma: PrismaClient;

beforeEach(async () => {
  prisma = new PrismaClient({
    adapter: new PrismaBetterSqlite3({ url: ":memory:" }),
  });
  getPrismaClient.mockResolvedValue(prisma);
  await prisma.$executeRawUnsafe("CREATE TABLE user (id TEXT PRIMARY KEY)");
  await prisma.$executeRawUnsafe("INSERT INTO user VALUES ('one'), ('two')");
  await prisma.$executeRawUnsafe(
    readFileSync(
      "prisma/migrations/20261216213000_appearance_preference/migration.sql",
      "utf8",
    ),
  );
});

afterEach(async () => {
  await prisma.$disconnect();
});

function request(session: string, body?: unknown, expectedUserId?: string) {
  return new Request(endpoint, {
    method: body ? "PATCH" : "GET",
    headers: {
      authorization: `Bearer ${session}`,
      "content-type": "application/json",
      ...(expectedUserId !== undefined && {
        "X-Expected-User-Id": expectedUserId,
      }),
    },
    body: JSON.stringify(body),
  });
}

test("persists the preference across sessions only for its owner", async () => {
  const initial = await GET(request("one-desktop"));
  expect(initial.headers.get("cache-control")).toContain("no-store");
  expect(await initial.json()).toEqual({ pureBlack: false });
  expect(await prisma.appearancePreference.count()).toBe(0);
  expect(
    await (await PATCH(request("one-desktop", { pureBlack: true }))).json(),
  ).toEqual({ pureBlack: true });
  expect(await (await GET(request("one-phone"))).json()).toEqual({
    pureBlack: true,
  });
  expect(await (await GET(request("two-desktop"))).json()).toEqual({
    pureBlack: false,
  });
  expect(
    await (await PATCH(request("one-phone", { pureBlack: false }))).json(),
  ).toEqual({ pureBlack: false });
  expect(await prisma.appearancePreference.count()).toBe(1);
  await prisma.$executeRawUnsafe("DELETE FROM user WHERE id = 'one'");
  expect(await prisma.appearancePreference.count()).toBe(0);
});

test("accepts reads and writes for the account shown in the tab", async () => {
  const write = await PATCH(request("one-desktop", { pureBlack: true }, "one"));
  expect(write.status).toBe(200);
  const read = await GET(request("one-phone", undefined, "one"));
  expect(await read.json()).toEqual({ pureBlack: true });
});

test("rejects stale tabs before reading or changing either account", async () => {
  await PATCH(request("one-desktop", { pureBlack: false }));
  const read = await GET(request("two-desktop", undefined, "one"));
  const write = await PATCH(request("two-desktop", { pureBlack: true }, "one"));
  const invalidWrite = await PATCH(request("two-desktop", {}, "one"));
  for (const response of [read, write, invalidWrite]) {
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: { code: "CONFLICT", message: expect.any(String) },
    });
  }
  expect(read.headers.get("cache-control")).toContain("no-store");
  expect(await prisma.appearancePreference.findMany()).toEqual([
    { userId: "one", pureBlack: false },
  ]);
});

test("rejects anonymous, cross-origin, invalid and targeted writes", async () => {
  expect((await GET(new Request(endpoint))).status).toBe(401);
  expect(
    (
      await PATCH(
        new Request(endpoint, {
          method: "PATCH",
          headers: {
            cookie: "better-auth.session_token=token",
            origin: "https://other.example",
          },
        }),
      )
    ).status,
  ).toBe(403);
  for (const input of [
    {},
    { pureBlack: "true" },
    { pureBlack: true, userId: "two" },
  ]) {
    expect((await PATCH(request("one-desktop", input))).status).toBe(400);
  }
  expect(await prisma.appearancePreference.count()).toBe(0);
});
