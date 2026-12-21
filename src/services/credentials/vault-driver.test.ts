// @vitest-environment node
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test, vi } from "vitest";

import type { VaultCredentialStoreConfig } from "./config";
import { CREDENTIALS } from "./types";
import { VaultCredentialDriver } from "./vault-driver";

function config(
  overrides: Partial<VaultCredentialStoreConfig> = {},
): VaultCredentialStoreConfig {
  return {
    storageType: "vault",
    address: new URL("https://vault.test:8200/base"),
    token: "vault-token-secret",
    namespace: "team-a",
    mount: "secret",
    pathPrefix: "ai-development-environment/credentials",
    headers: { "X-Tenant": "blue" },
    caCertPath: null,
    tlsServerName: null,
    skipVerify: false,
    readOnly: false,
    ...overrides,
  };
}

function response(statusCode: number, body: unknown = {}) {
  return {
    statusCode,
    body: { text: async () => JSON.stringify(body) },
  };
}

describe("VaultCredentialDriver", () => {
  const directories: string[] = [];

  afterEach(async () => {
    await Promise.all(
      directories
        .splice(0)
        .map((directory) => rm(directory, { recursive: true, force: true })),
    );
  });

  describe("credential data reads", () => {
    const descriptor = CREDENTIALS.jiraApiToken;
    const valid = response(200, {
      data: {
        data: {
          value: Buffer.from("synthetic").toString("base64"),
          version: 1,
          kind: descriptor.kind,
        },
      },
    });

    function setup() {
      vi.useFakeTimers();
      vi.spyOn(Math, "random").mockReturnValue(0);
      const request = vi.fn();
      const driver = new VaultCredentialDriver(
        config(),
        request as never,
        () => ({}) as never,
      );
      return { driver, request };
    }

    function stalled(signal: AbortSignal) {
      return new Promise<never>((_, reject) => {
        signal.addEventListener("abort", () => reject(new Error("secret")));
      });
    }

    afterEach(() => {
      vi.restoreAllMocks();
      vi.useRealTimers();
    });

    test.each(["headers", "body"])(
      "recovers from an expired signal waiting for %s",
      async (stage) => {
        const { driver, request } = setup();
        request
          .mockImplementationOnce(async (_, { signal }) =>
            stage === "headers"
              ? stalled(signal)
              : { statusCode: 200, body: { text: () => stalled(signal) } },
          )
          .mockResolvedValueOnce(valid);
        const result = expect(driver.get(descriptor)).resolves.toEqual(
          Buffer.from("synthetic"),
        );
        await vi.advanceTimersByTimeAsync(10_099);
        expect(request).toHaveBeenCalledOnce();
        expect(request.mock.calls[0][1].signal.aborted).toBe(true);
        await vi.advanceTimersByTimeAsync(1);
        await result;
        expect(request).toHaveBeenCalledTimes(2);
        expect(request.mock.calls[1][1]).toMatchObject({
          signal: expect.any(AbortSignal),
          headersTimeout: 1_900,
          bodyTimeout: 1_900,
        });
        expect(request.mock.calls[1][1].signal.aborted).toBe(false);
      },
    );

    test.each([
      new DOMException("secret", "TimeoutError"),
      { code: "ECONNRESET" },
      { code: "ETIMEDOUT" },
      { code: "UND_ERR_SOCKET" },
      { code: "UND_ERR_CONNECT_TIMEOUT" },
      { cause: { code: "UND_ERR_HEADERS_TIMEOUT" } },
      { cause: { code: "UND_ERR_BODY_TIMEOUT" } },
      { cause: new DOMException("secret", "TimeoutError") },
    ])("recovers from a transient failure %o", async (error) => {
      const { driver, request } = setup();
      request.mockRejectedValueOnce(error).mockResolvedValueOnce(valid);
      const result = expect(driver.get(descriptor)).resolves.toEqual(
        Buffer.from("synthetic"),
      );
      await vi.advanceTimersByTimeAsync(100);
      await result;
      expect(request).toHaveBeenCalledTimes(2);
      expect(request.mock.calls[1][1].signal).not.toBe(
        request.mock.calls[0][1].signal,
      );
      expect(request.mock.calls[1][1].headersTimeout).toBe(10_000);
    });

    test("discards a retry response if a write started while it was in flight", async () => {
      const { driver, request } = setup();
      const retry = Promise.withResolvers<typeof valid>();
      let current = true;
      request
        .mockResolvedValueOnce(response(503))
        .mockReturnValueOnce(retry.promise);
      const read = driver.get(descriptor, () => current);
      await vi.advanceTimersByTimeAsync(100);
      expect(request).toHaveBeenCalledTimes(2);
      current = false;
      retry.resolve(valid);
      await expect(read).rejects.toThrow("credential changed");
    });

    test.each([502, 503, 504])(
      "cleans up HTTP %i before retrying",
      async (status) => {
        const { driver, request } = setup();
        request
          .mockResolvedValueOnce(response(status, { errors: ["secret-body"] }))
          .mockResolvedValueOnce(valid);
        const result = expect(driver.get(descriptor)).resolves.toEqual(
          Buffer.from("synthetic"),
        );
        await vi.advanceTimersByTimeAsync(99);
        expect(request).toHaveBeenCalledOnce();
        expect(request.mock.calls[0][1].signal.aborted).toBe(true);
        await vi.advanceTimersByTimeAsync(1);
        await result;
        expect(request).toHaveBeenCalledTimes(2);
        expect(request.mock.calls[1][1].signal).not.toBe(
          request.mock.calls[0][1].signal,
        );
      },
    );

    test("reports the final gateway status after the maximum jitter", async () => {
      const { driver, request } = setup();
      vi.mocked(Math.random).mockReturnValue(0.999);
      request.mockResolvedValue(
        response(503, { errors: ["vault-token-secret"] }),
      );
      const failure = expect(driver.get(descriptor)).rejects.toMatchObject({
        message: "Vault credential read failed (HTTP 503, 2 attempts, 250 ms)",
      });
      await vi.advanceTimersByTimeAsync(250);
      await failure;
      expect(request).toHaveBeenCalledTimes(2);
    });

    test("does not retry or expose dispatcher configuration failures", async () => {
      vi.useFakeTimers();
      const request = vi.fn();
      const factory = vi.fn(() => {
        throw Object.assign(new Error("vault-token-secret"), {
          code: "ECONNRESET",
        });
      });
      const driver = new VaultCredentialDriver(
        config(),
        request as never,
        factory,
      );
      await expect(driver.get(descriptor)).rejects.toMatchObject({
        message:
          "Vault credential read failed (CONFIGURATION, 0 attempts, 0 ms)",
      });
      expect(factory).toHaveBeenCalledOnce();
      expect(request).not.toHaveBeenCalled();
    });

    test("caps both attempts together and lets an independent read recover", async () => {
      const { driver, request } = setup();
      request
        .mockImplementationOnce((_, { signal }) => stalled(signal))
        .mockImplementationOnce(async (_, { signal }) => ({
          statusCode: 200,
          body: { text: () => stalled(signal) },
        }))
        .mockResolvedValueOnce(valid);
      const failure = expect(driver.get(descriptor)).rejects.toThrow(
        /^Vault credential read failed \(TIMEOUT, 2 attempts, 12000 ms\)$/,
      );
      await vi.advanceTimersByTimeAsync(12_000);
      expect(request).toHaveBeenCalledTimes(2);
      await failure;
      await expect(driver.get(descriptor)).resolves.toEqual(
        Buffer.from("synthetic"),
      );
      expect(request).toHaveBeenCalledTimes(3);
    });

    test("skips a retry if the event loop wakes past the deadline", async () => {
      const { driver, request } = setup();
      request.mockRejectedValue({ code: "ECONNRESET" });
      const failure = expect(driver.get(descriptor)).rejects.toThrow(
        /^Vault credential read failed \(ECONNRESET, 1 attempt, 12001 ms\)$/,
      );
      await vi.advanceTimersByTimeAsync(1);
      vi.spyOn(performance, "now").mockReturnValue(12_001);
      await vi.advanceTimersByTimeAsync(250);
      await failure;
      expect(request).toHaveBeenCalledOnce();
    });

    test("sanitizes a wrapped socket reset during body consumption", async () => {
      const { driver, request } = setup();
      request.mockResolvedValue({
        statusCode: 200,
        body: {
          text: async () => {
            throw new Error("vault-token-secret", {
              cause: { code: "UND_ERR_SOCKET", message: "secret-body" },
            });
          },
        },
      });
      const failure = expect(driver.get(descriptor)).rejects.toThrow(
        /^Vault credential read failed \(UND_ERR_SOCKET, 2 attempts, 100 ms\)$/,
      );
      await vi.advanceTimersByTimeAsync(100);
      await failure;
      expect(request).toHaveBeenCalledTimes(2);
    });

    test.each([401, 403, 404, 429, 500])(
      "does not retry HTTP %i even with a broken body",
      async (status) => {
        const { driver, request } = setup();
        request.mockResolvedValue({
          statusCode: status,
          body: {
            text: async () => {
              throw { code: "ECONNRESET", message: "secret" };
            },
          },
        });
        const read = driver.get(descriptor);
        if (status === 404) await expect(read).resolves.toBeNull();
        else
          await expect(read).rejects.toMatchObject({
            message: `Vault credential read failed (HTTP ${status}, 1 attempt, 0 ms)`,
          });
        expect(request).toHaveBeenCalledOnce();
      },
    );

    test.each([
      [{ code: 23 }, "UNKNOWN"],
      [{ code: "secret-value" }, "UNKNOWN"],
      [{ cause: { code: "vault-token-secret" } }, "UNKNOWN"],
      [
        { code: "ERR_TLS_CERT_ALTNAME_INVALID" },
        "ERR_TLS_CERT_ALTNAME_INVALID",
      ],
      [{ name: "AbortError", cause: { code: "ECONNRESET" } }, "ABORTED"],
      [{ code: "UND_ERR_ABORTED" }, "ABORTED"],
      [{ cause: { code: "UND_ERR_ABORT" } }, "ABORTED"],
      [
        { code: "UND_ERR_RES_EXCEEDED_MAX_SIZE" },
        "UND_ERR_RES_EXCEEDED_MAX_SIZE",
      ],
      [{ code: "ABORT_ERR" }, "ABORTED"],
    ] as const)(
      "never replays or leaks a permanent error %o",
      async (error, category) => {
        const { driver, request } = setup();
        request.mockRejectedValue({
          ...error,
          message: "vault-token-secret, blue, https://vault.test",
        });
        const failure = expect(driver.get(descriptor)).rejects.toMatchObject({
          message: `Vault credential read failed (${category}, 1 attempt, 0 ms)`,
        });
        await vi.advanceTimersByTimeAsync(250);
        await failure;
        expect(request).toHaveBeenCalledOnce();
      },
    );

    test.each([
      "secret-body",
      JSON.stringify({
        data: {
          data: {
            version: 1,
            kind: CREDENTIALS.gitlabAccessToken.kind,
            value: "secret-value",
          },
        },
      }),
    ])("does not replay or disclose invalid credentials", async (body) => {
      const { driver, request } = setup();
      request.mockResolvedValue({
        statusCode: 200,
        body: { text: async () => body },
      });
      await expect(driver.get(descriptor)).rejects.toMatchObject({
        message:
          "Vault credential read failed (invalid credential payload, 1 attempt, 0 ms)",
      });
      expect(request).toHaveBeenCalledOnce();
    });

    test.each(["list", "write", "delete"])(
      "never replays %s after dispatch",
      async (operation) => {
        const { driver, request } = setup();
        request.mockResolvedValue({
          statusCode: 200,
          body: {
            text: async () => {
              throw { code: "UND_ERR_SOCKET", message: "secret" };
            },
          },
        });
        const result =
          operation === "write"
            ? driver.set(descriptor, Buffer.from("secret"))
            : operation === "list"
              ? driver.list()
              : driver.delete(descriptor);
        const failure = expect(result).rejects.toThrow("UND_ERR_SOCKET");
        await vi.advanceTimersByTimeAsync(250);
        await failure;
        expect(request).toHaveBeenCalledOnce();
      },
    );
  });

  test("uses KV v2 data paths and sends standard plus custom headers", async () => {
    const request = vi.fn().mockResolvedValue(
      response(200, {
        data: {
          data: {
            value: Buffer.from("jira-secret").toString("base64"),
            version: 1,
            kind: CREDENTIALS.jiraApiToken.kind,
          },
        },
      }),
    );
    const driver = new VaultCredentialDriver(
      config(),
      request as never,
      () => ({}) as never,
    );

    await expect(driver.get(CREDENTIALS.jiraApiToken)).resolves.toEqual(
      Buffer.from("jira-secret"),
    );
    const [url, options] = request.mock.calls[0];
    expect(url).toBe(
      "https://vault.test:8200/base/v1/secret/data/ai-development-environment/credentials/jira/default/api-token",
    );
    expect(options.headers).toMatchObject({
      "X-Tenant": "blue",
      accept: "application/json",
      "x-vault-request": "true",
      "x-vault-token": "vault-token-secret",
      "x-vault-namespace": "team-a",
    });
    expect(options.headersTimeout).toBe(10_000);
    expect(options.bodyTimeout).toBe(10_000);
    expect(options.signal).toBeInstanceOf(AbortSignal);
  });

  test("writes versioned payloads and permanently deletes KV metadata", async () => {
    const request = vi.fn().mockResolvedValue(response(204));
    const driver = new VaultCredentialDriver(
      config({ address: new URL("https://vault.test") }),
      request as never,
      () => ({}) as never,
    );
    await driver.set(CREDENTIALS.githubPersonalAccessToken, Buffer.from("pat"));
    await driver.delete(CREDENTIALS.githubPersonalAccessToken);

    const [writeUrl, writeOptions] = request.mock.calls[0];
    expect(writeUrl).toContain(
      "/v1/secret/data/ai-development-environment/credentials/github/default/personal-access-token",
    );
    expect(JSON.parse(writeOptions.body)).toEqual({
      data: {
        value: Buffer.from("pat").toString("base64"),
        version: 1,
        kind: CREDENTIALS.githubPersonalAccessToken.kind,
        ownerId: CREDENTIALS.githubPersonalAccessToken.ownerId,
      },
    });
    expect(request.mock.calls[1][0]).toContain(
      "/v1/secret/metadata/ai-development-environment/credentials/github/default/personal-access-token",
    );
    expect(request.mock.calls[1][1].method).toBe("DELETE");
  });

  test("returns null on 404 and does not expose Vault response bodies", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(response(404, { errors: ["secret-body"] }))
      .mockResolvedValueOnce(response(403, { errors: ["vault-token-secret"] }));
    const driver = new VaultCredentialDriver(
      config(),
      request as never,
      () => ({}) as never,
    );
    await expect(driver.get(CREDENTIALS.jiraApiToken)).resolves.toBeNull();
    const failure = driver.get(CREDENTIALS.jiraApiToken);
    await expect(failure).rejects.toThrow("HTTP 403");
    await expect(failure).rejects.not.toThrow("vault-token-secret");
  });

  test("describes stored credentials without returning the secret", async () => {
    const request = vi.fn().mockResolvedValue(
      response(200, {
        data: {
          data: {
            value: Buffer.from("jira-secret").toString("base64"),
            version: 1,
            kind: CREDENTIALS.jiraApiToken.kind,
            ownerId: "default",
          },
        },
      }),
    );
    const driver = new VaultCredentialDriver(
      config(),
      request as never,
      () => ({}) as never,
    );

    const described = await driver.describe(CREDENTIALS.jiraApiToken.id);
    expect(described).toEqual({
      id: CREDENTIALS.jiraApiToken.id,
      kind: CREDENTIALS.jiraApiToken.kind,
      ownerId: "default",
    });
    expect(JSON.stringify(described)).not.toContain("jira-secret");
  });

  test("recovers the owner from the path when the payload predates it", async () => {
    const request = vi.fn().mockResolvedValue(
      response(200, {
        data: {
          data: {
            value: Buffer.from("headers").toString("base64"),
            version: 1,
            kind: "external-mcp-server-headers",
          },
        },
      }),
    );
    const driver = new VaultCredentialDriver(
      config(),
      request as never,
      () => ({}) as never,
    );

    await expect(
      driver.describe("external-mcp-server/server-7/headers"),
    ).resolves.toEqual({
      id: "external-mcp-server/server-7/headers",
      kind: "external-mcp-server-headers",
      ownerId: "server-7",
    });
  });

  test("rejects payloads whose kind is not a known credential", async () => {
    const request = vi.fn().mockResolvedValue(
      response(200, {
        data: {
          data: {
            value: Buffer.from("someone-elses-secret").toString("base64"),
            version: 1,
            kind: "unrelated-application-secret",
          },
        },
      }),
    );
    const driver = new VaultCredentialDriver(
      config(),
      request as never,
      () => ({}) as never,
    );

    await expect(driver.describe("unrelated/default/secret")).rejects.toThrow(
      "invalid credential payload",
    );
  });

  test("walks nested KV metadata folders when listing", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(response(200, { data: { keys: ["jira/"] } }))
      .mockResolvedValueOnce(response(200, { data: { keys: ["default/"] } }))
      .mockResolvedValueOnce(response(200, { data: { keys: ["api-token"] } }))
      .mockResolvedValue(response(404));
    const driver = new VaultCredentialDriver(
      config(),
      request as never,
      () => ({}) as never,
    );

    await expect(driver.list()).resolves.toEqual(["jira/default/api-token"]);
    expect(request.mock.calls[0][0]).toBe(
      "https://vault.test:8200/base/v1/secret/metadata/ai-development-environment/credentials?list=true",
    );
    expect(request.mock.calls[2][0]).toContain(
      "/metadata/ai-development-environment/credentials/jira/default?list=true",
    );
  });

  test("counts folders toward the metadata traversal cap", async () => {
    const request = vi.fn().mockResolvedValue(
      response(200, {
        data: {
          keys: Array.from({ length: 600 }, (_, index) => `folder-${index}/`),
        },
      }),
    );
    const driver = new VaultCredentialDriver(
      config(),
      request as never,
      () => ({}) as never,
    );

    await expect(driver.list()).resolves.toEqual([]);
    expect(request).toHaveBeenCalledOnce();
  });

  test("refuses writes and deletes on a read-only install", async () => {
    const request = vi.fn();
    const driver = new VaultCredentialDriver(
      config({ readOnly: true }),
      request as never,
      () => ({}) as never,
    );

    await expect(
      driver.set(CREDENTIALS.jiraApiToken, Buffer.from("token")),
    ).rejects.toThrow("read-only Vault");
    await expect(driver.delete(CREDENTIALS.jiraApiToken)).rejects.toThrow(
      "read-only Vault",
    );
    expect(request).not.toHaveBeenCalled();
  });

  test("reports a denied write as read-only access rather than a bare 403", async () => {
    const request = vi
      .fn()
      .mockResolvedValue(response(403, { errors: ["permission denied"] }));
    const driver = new VaultCredentialDriver(
      config(),
      request as never,
      () => ({}) as never,
    );

    const failure = driver.set(CREDENTIALS.jiraApiToken, Buffer.from("token"));
    await expect(failure).rejects.toThrow("read-only access");
    await expect(failure).rejects.toMatchObject({
      code: "CREDENTIAL_STORE_READ_ONLY",
    });
  });

  test("sanitizes transport errors and configures CA, SNI, and verification", async () => {
    const directory = await mkdtemp(join(tmpdir(), "ade-vault-ca-"));
    directories.push(directory);
    const caPath = join(directory, "ca.pem");
    await writeFile(caPath, "test-ca");
    const dispatcherFactory = vi.fn(() => ({}) as never);
    const transportError = Object.assign(
      new Error("request with vault-token-secret and blue failed"),
      { code: "UND_ERR_CONNECT_TIMEOUT" },
    );
    const request = vi.fn().mockRejectedValue(transportError);
    const driver = new VaultCredentialDriver(
      config({
        caCertPath: caPath,
        tlsServerName: "vault.internal",
        skipVerify: true,
      }),
      request as never,
      dispatcherFactory,
    );
    await driver.initialize();
    expect(dispatcherFactory).toHaveBeenCalledWith(
      expect.objectContaining({
        maxResponseSize: 64 * 1024 * 1024,
        connect: expect.objectContaining({
          ca: Buffer.from("test-ca"),
          servername: "vault.internal",
          rejectUnauthorized: false,
        }),
      }),
    );
    const failure = driver.get(CREDENTIALS.jiraApiToken);
    await expect(failure).rejects.toThrow("UND_ERR_CONNECT_TIMEOUT");
    await expect(failure).rejects.not.toThrow("vault-token-secret");
    await expect(failure).rejects.not.toThrow("blue");
  });
});
