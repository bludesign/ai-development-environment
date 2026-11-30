// @vitest-environment node
import { beforeEach, describe, expect, test, vi } from "vitest";

const { requireUserRequest, exportTsv } = vi.hoisted(() => ({
  requireUserRequest: vi.fn(),
  exportTsv: vi.fn(),
}));
vi.mock("@/services/auth", () => ({ requireUserRequest }));
vi.mock("@/services/server-services", () => ({
  getServerServices: () => ({ iosDevicesService: { exportTsv } }),
}));

import { GET, POST } from "./route";

const url = "https://example.test/api/ios/devices/export.tsv";
function post(body: string) {
  return POST(new Request(url, { method: "POST", body }));
}

beforeEach(() => {
  vi.resetAllMocks();
  requireUserRequest.mockResolvedValue(null);
  exportTsv.mockResolvedValue("export");
});

describe("Apple TSV exports", () => {
  test("keeps the full GET export and downloads just the POST selection", async () => {
    await GET(new Request(url));
    expect(exportTsv).toHaveBeenCalledWith();
    const response = await post(JSON.stringify({ ids: ["a", "b"] }));
    expect(exportTsv).toHaveBeenCalledWith(["a", "b"]);
    expect(response.headers.get("content-type")).toContain(
      "text/tab-separated-values",
    );
    expect(await response.text()).toBe("export\n");
  });

  test.each([
    "{",
    "null",
    "{}",
    '{"ids":[]}',
    '{"ids":[null]}',
    '{"ids":[" "]}',
  ])("rejects invalid selections (%s)", async (body) => {
    expect((await post(body)).status).toBe(400);
    expect(exportTsv).not.toHaveBeenCalled();
  });

  test("requires user authorization for both export modes", async () => {
    requireUserRequest.mockResolvedValue(new Response(null, { status: 401 }));
    expect((await GET(new Request(url))).status).toBe(401);
    expect((await post(JSON.stringify({ ids: ["a"] }))).status).toBe(401);
    expect(exportTsv).not.toHaveBeenCalled();
  });
});
