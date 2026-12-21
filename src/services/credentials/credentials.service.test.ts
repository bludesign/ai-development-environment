// @vitest-environment node
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import Database from "better-sqlite3";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest";

import { PrismaClient } from "@/generated/prisma/client";

import {
  CredentialService,
  resetCredentialAdoptionForTests,
} from "./credentials.service";
import { jiraConnectionSettings } from "./connection-settings";
import { withCredentialMutationLocks } from "./mutation-locks";
import {
  apnsCertificateCredential,
  CREDENTIALS,
  encodeJsonCredential,
} from "./types";

function appSecret(): Record<string, string> {
  return { APP_SECRET: randomBytes(32).toString("base64") };
}

/**
 * Writes a row the way a database predating unconditional encryption would have.
 * The service can no longer produce one, but `initialize()` still has to sweep it.
 */
async function writePlaintextRow(
  prisma: InstanceType<typeof PrismaClient>,
  descriptor: { id: string; kind: string },
  value: string,
): Promise<void> {
  await prisma.credential.create({
    data: {
      id: descriptor.id,
      kind: descriptor.kind,
      ownerId: "default",
      storageType: "database",
      payload: Uint8Array.from(Buffer.from(value)),
      encrypted: false,
    },
  });
}

const CREATE_CREDENTIAL_TABLE = `
  CREATE TABLE "Credential" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "kind" TEXT NOT NULL,
    "ownerId" TEXT,
    "storageType" TEXT NOT NULL,
    "payload" BLOB,
    "encrypted" BOOLEAN NOT NULL DEFAULT false,
    "encryptionVersion" INTEGER,
    "nonce" BLOB,
    "authTag" BLOB,
    "keyFingerprint" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
  )`;

describe("CredentialService database backend", () => {
  let directory: string;
  let templateDatabasePath: string;
  let databaseCount = 0;
  let databasePath: string;
  let prisma: InstanceType<typeof PrismaClient>;

  beforeAll(async () => {
    // On disk, not `:memory:`: the plaintext sweep test reads the raw database
    // and WAL bytes back to prove the secret is gone from the files themselves.
    directory = await mkdtemp(join(tmpdir(), "ade-credentials-"));
    templateDatabasePath = join(directory, "template.db");
    const database = new Database(templateDatabasePath);
    database.exec(CREATE_CREDENTIAL_TABLE);
    database.close();
  });

  beforeEach(async () => {
    databasePath = join(directory, `test-${(databaseCount += 1)}.db`);
    await copyFile(templateDatabasePath, databasePath);
    prisma = new PrismaClient({
      adapter: new PrismaBetterSqlite3({ url: databasePath }),
    });
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  afterAll(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  test("encrypts database credentials with no configuration beyond APP_SECRET", async () => {
    const service = new CredentialService({ env: appSecret(), prisma });
    await service.setText(CREDENTIALS.jiraApiToken, "jira-secret");

    const row = await prisma.credential.findUniqueOrThrow({
      where: { id: CREDENTIALS.jiraApiToken.id },
    });
    expect(row.encrypted).toBe(true);
    expect(Buffer.from(row.payload!).toString("utf8")).not.toBe("jira-secret");
    await expect(service.getText(CREDENTIALS.jiraApiToken)).resolves.toBe(
      "jira-secret",
    );
    await expect(service.status()).resolves.toMatchObject({
      state: "READY",
      encryptionState: "ENCRYPTED",
      warnings: [],
    });
  });

  test("refuses database storage when APP_SECRET is absent", async () => {
    const service = new CredentialService({ env: {}, prisma });
    const status = await service.status();
    expect(status).toMatchObject({ state: "ERROR", encryptionState: "ERROR" });
    expect(status.warnings.map(({ code }) => code)).toEqual([
      "APP_SECRET_INVALID",
    ]);
  });

  test("returns decoded JSON with credential metadata timestamps", async () => {
    const service = new CredentialService({ env: appSecret(), prisma });
    const value = { siteUrl: "https://jira.example.test", email: "dev@test" };
    await service.setJson(CREDENTIALS.jiraConnectionSettings, value);

    const stored = await service.getJsonWithMetadata(
      CREDENTIALS.jiraConnectionSettings,
    );
    const row = await prisma.credential.findUniqueOrThrow({
      where: { id: CREDENTIALS.jiraConnectionSettings.id },
    });
    expect(stored).toEqual({
      value,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    });
  });

  test("validates typed JSON credentials when reading them", async () => {
    const service = new CredentialService({ env: appSecret(), prisma });
    await service.setJson(CREDENTIALS.jiraConnectionSettings, {
      siteUrl: 42,
      email: "dev@example.test",
    });

    await expect(
      service.getValidatedJson(
        CREDENTIALS.jiraConnectionSettings,
        jiraConnectionSettings,
      ),
    ).rejects.toMatchObject({ code: "CREDENTIAL_DATA_INVALID" });
  });

  test("encrypts new payloads and round trips without exposing payloads in inventory", async () => {
    const key = randomBytes(32).toString("base64");
    const service = new CredentialService({
      env: { APP_SECRET: key },
      prisma,
    });
    await service.setText(
      CREDENTIALS.githubPersonalAccessToken,
      "github-secret",
    );

    const row = await prisma.credential.findUniqueOrThrow({
      where: { id: CREDENTIALS.githubPersonalAccessToken.id },
    });
    expect(row.encrypted).toBe(true);
    expect(Buffer.from(row.payload!).toString("utf8")).not.toBe(
      "github-secret",
    );
    expect(row.nonce).toHaveLength(12);
    expect(row.authTag).toHaveLength(16);
    await expect(
      service.getText(CREDENTIALS.githubPersonalAccessToken),
    ).resolves.toBe("github-secret");
    expect(JSON.stringify(await service.list())).not.toContain("github-secret");
  });

  test("rejects tampered ciphertext", async () => {
    const service = new CredentialService({
      env: { APP_SECRET: randomBytes(32).toString("base64") },
      prisma,
    });
    await service.setText(CREDENTIALS.jiraApiToken, "jira-secret");
    const row = await prisma.credential.findUniqueOrThrow({
      where: { id: CREDENTIALS.jiraApiToken.id },
    });
    const payload = Uint8Array.from(row.payload!);
    payload[0] ^= 1;
    await prisma.credential.update({
      where: { id: row.id },
      data: { payload },
    });
    await expect(service.getText(CREDENTIALS.jiraApiToken)).rejects.toThrow(
      "could not be decrypted",
    );
  });

  test("blocks a changed APP_SECRET when encrypted rows exist", async () => {
    const originalKey = randomBytes(32).toString("base64");
    await new CredentialService({
      env: { APP_SECRET: originalKey },
      prisma,
    }).setText(CREDENTIALS.jiraApiToken, "jira-secret");

    const changed = new CredentialService({
      env: { APP_SECRET: randomBytes(32).toString("base64") },
      prisma,
    });
    await expect(changed.ensureInitialized()).rejects.toMatchObject({
      code: "CREDENTIAL_KEY_MISMATCH",
    });
    const status = await changed.status();
    expect(status).toMatchObject({ state: "ERROR", encryptionState: "ERROR" });
    expect(status.warnings.map(({ code }) => code)).toEqual([
      "CREDENTIAL_KEY_MISMATCH",
    ]);
  });

  test("re-encrypts stored credentials when APP_SECRET_PREVIOUS names the old root", async () => {
    const originalKey = randomBytes(32).toString("base64");
    await new CredentialService({
      env: { APP_SECRET: originalKey },
      prisma,
    }).setText(CREDENTIALS.jiraApiToken, "jira-secret");
    const before = await prisma.credential.findUniqueOrThrow({
      where: { id: CREDENTIALS.jiraApiToken.id },
    });

    const rotated = new CredentialService({
      env: {
        APP_SECRET: randomBytes(32).toString("base64"),
        APP_SECRET_PREVIOUS: originalKey,
      },
      prisma,
    });
    await expect(rotated.ensureInitialized()).resolves.not.toThrow();
    await expect(rotated.getText(CREDENTIALS.jiraApiToken)).resolves.toBe(
      "jira-secret",
    );

    const after = await prisma.credential.findUniqueOrThrow({
      where: { id: CREDENTIALS.jiraApiToken.id },
    });
    expect(after.keyFingerprint).not.toBe(before.keyFingerprint);
    expect(Buffer.from(after.payload!)).not.toEqual(
      Buffer.from(before.payload!),
    );

    // Rotation is idempotent: a second start with the same pair changes nothing.
    await rotated.ensureInitialized();
    await expect(rotated.getText(CREDENTIALS.jiraApiToken)).resolves.toBe(
      "jira-secret",
    );
  });

  test("still refuses to start when no previous root explains the mismatch", async () => {
    await new CredentialService({
      env: { APP_SECRET: randomBytes(32).toString("base64") },
      prisma,
    }).setText(CREDENTIALS.jiraApiToken, "jira-secret");

    const wrong = new CredentialService({
      env: {
        APP_SECRET: randomBytes(32).toString("base64"),
        APP_SECRET_PREVIOUS: randomBytes(32).toString("base64"),
      },
      prisma,
    });
    await expect(wrong.ensureInitialized()).rejects.toMatchObject({
      code: "CREDENTIAL_KEY_MISMATCH",
    });
  });

  test("atomically encrypts legacy plaintext rows at startup", async () => {
    await writePlaintextRow(prisma, CREDENTIALS.jiraApiToken, "jira-secret");
    await writePlaintextRow(
      prisma,
      CREDENTIALS.githubPersonalAccessToken,
      "github-secret",
    );

    const encrypted = new CredentialService({
      env: { APP_SECRET: randomBytes(32).toString("base64") },
      prisma,
    });
    await Promise.all([
      encrypted.ensureInitialized(),
      encrypted.ensureInitialized(),
      encrypted.ensureInitialized(),
    ]);
    expect(await prisma.credential.count({ where: { encrypted: true } })).toBe(
      2,
    );
    await expect(encrypted.getText(CREDENTIALS.jiraApiToken)).resolves.toBe(
      "jira-secret",
    );
  });

  test("removes swept plaintext from the SQLite database and WAL", async () => {
    await prisma.$queryRawUnsafe("PRAGMA journal_mode = WAL;");
    const secret = `plaintext-that-must-be-erased-${randomBytes(24).toString("hex")}`;
    await writePlaintextRow(prisma, CREDENTIALS.jiraApiToken, secret);
    await prisma.$queryRawUnsafe("PRAGMA wal_checkpoint(TRUNCATE);");

    expect((await readFile(databasePath)).includes(Buffer.from(secret))).toBe(
      true,
    );

    const encrypted = new CredentialService({
      env: { APP_SECRET: randomBytes(32).toString("base64") },
      prisma,
    });
    await encrypted.ensureInitialized();

    expect((await readFile(databasePath)).includes(Buffer.from(secret))).toBe(
      false,
    );
    const wal = await readFile(`${databasePath}-wal`).catch(
      (error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          return Buffer.alloc(0);
        }
        throw error;
      },
    );
    expect(wal).toHaveLength(0);
  });

  test("rolls back the entire startup sweep if one plaintext row is invalid", async () => {
    await prisma.credential.createMany({
      data: [
        {
          id: CREDENTIALS.jiraApiToken.id,
          kind: CREDENTIALS.jiraApiToken.kind,
          ownerId: "default",
          storageType: "database",
          payload: Uint8Array.from(Buffer.from("jira-secret")),
        },
        {
          id: CREDENTIALS.githubPersonalAccessToken.id,
          kind: CREDENTIALS.githubPersonalAccessToken.kind,
          ownerId: "default",
          storageType: "database",
          payload: null,
        },
      ],
    });
    const service = new CredentialService({
      env: { APP_SECRET: randomBytes(32).toString("base64") },
      prisma,
    });
    await expect(service.ensureInitialized()).rejects.toMatchObject({
      code: "CREDENTIAL_DATA_INVALID",
    });
    expect(await prisma.credential.count({ where: { encrypted: true } })).toBe(
      0,
    );
  });

  test("deletes unreadable database rows and permits replacement credentials", async () => {
    const originalKey = randomBytes(32).toString("base64");
    await new CredentialService({
      env: { APP_SECRET: originalKey },
      prisma,
    }).setText(CREDENTIALS.jiraApiToken, "old-secret");

    const replacementKey = randomBytes(32).toString("base64");
    const service = new CredentialService({
      env: { APP_SECRET: replacementKey },
      prisma,
    });
    await expect(service.status()).resolves.toMatchObject({
      state: "ERROR",
      warnings: [
        expect.objectContaining({
          code: "CREDENTIAL_KEY_MISMATCH",
        }),
      ],
    });

    const metadataOnlyMutation = vi.fn(async () => undefined);
    await service.delete(
      CREDENTIALS.githubPersonalAccessToken,
      metadataOnlyMutation,
    );
    expect(metadataOnlyMutation).toHaveBeenCalledOnce();

    await service.delete(CREDENTIALS.jiraApiToken);
    await service.setText(CREDENTIALS.jiraApiToken, "replacement-secret");
    await expect(service.getText(CREDENTIALS.jiraApiToken)).resolves.toBe(
      "replacement-secret",
    );
  });

  test("keeps inventory available when Keychain is selected on Linux", async () => {
    const loader = vi.fn();
    const service = new CredentialService({
      env: { CREDENTIAL_STORAGE_TYPE: "keychain" },
      platform: "linux",
      prisma,
      keychainModuleLoader: loader,
    });
    await expect(service.status()).resolves.toMatchObject({
      storageType: "keychain",
      state: "ERROR",
      warnings: [{ code: "KEYCHAIN_UNSUPPORTED_PLATFORM" }],
    });
    await expect(service.list()).resolves.toEqual([]);
    await expect(service.getText(CREDENTIALS.jiraApiToken)).rejects.toThrow(
      "only available",
    );
    expect(loader).not.toHaveBeenCalled();
  });

  test("reports backend mismatches and requires re-entry", async () => {
    await prisma.credential.create({
      data: {
        id: CREDENTIALS.jiraApiToken.id,
        kind: CREDENTIALS.jiraApiToken.kind,
        ownerId: "default",
        storageType: "vault",
      },
    });
    const service = new CredentialService({ env: appSecret(), prisma });
    await expect(service.status()).resolves.toMatchObject({
      state: "WARNING",
      mismatchCount: 1,
      warnings: expect.arrayContaining([
        expect.objectContaining({ code: "BACKEND_MISMATCH" }),
      ]),
    });
    await expect(
      service.getText(CREDENTIALS.jiraApiToken),
    ).rejects.toMatchObject({ code: "BACKEND_MISMATCH" });

    await service.setText(CREDENTIALS.jiraApiToken, "re-entered");
    await expect(service.getText(CREDENTIALS.jiraApiToken)).resolves.toBe(
      "re-entered",
    );
    expect(
      await prisma.credential.findUniqueOrThrow({
        where: { id: CREDENTIALS.jiraApiToken.id },
      }),
    ).toMatchObject({ storageType: "database" });
  });

  test("serializes overlapping external writes through rollback and metadata commit", async () => {
    const values = new Map<string, number[]>();
    const operations: string[] = [];
    const keychainModuleLoader = vi.fn(async () => ({
      AsyncEntry: class {
        constructor(
          readonly _service: string,
          readonly username: string,
        ) {}

        async getSecret() {
          return values.get(this.username) ?? null;
        }

        async setSecret(value: Uint8Array) {
          const copy = Uint8Array.from(value);
          operations.push(
            `set:${this.username}:${Buffer.from(copy).toString("utf8")}`,
          );
          values.set(this.username, Array.from(copy));
        }

        async deleteCredential() {
          operations.push(`delete:${this.username}`);
          return values.delete(this.username);
        }
      },
    }));
    const service = new CredentialService({
      env: { CREDENTIAL_STORAGE_TYPE: "keychain" },
      platform: "darwin",
      prisma,
      keychainModuleLoader,
    });
    const entries = (ownerId: string) => [
      {
        descriptor: { ...CREDENTIALS.cacheServerApiKey, ownerId },
        value: Buffer.from(`${ownerId}-api-key`),
      },
      {
        descriptor: { ...CREDENTIALS.cacheServerSettings, ownerId },
        value: Buffer.from(`${ownerId}-headers`),
      },
    ];

    let markFirstMutationStarted!: () => void;
    const firstMutationStarted = new Promise<void>((resolve) => {
      markFirstMutationStarted = resolve;
    });
    let allowFirstFailure!: () => void;
    const firstFailureAllowed = new Promise<void>((resolve) => {
      allowFirstFailure = resolve;
    });
    const first = service.setMany(entries("first"), async () => {
      markFirstMutationStarted();
      await firstFailureAllowed;
      throw new Error("first metadata failure");
    });
    const firstFailure = expect(first).rejects.toThrow(
      "first metadata failure",
    );
    await firstMutationStarted;

    const second = service.setMany(entries("second"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(operations).not.toContain(
      `set:${CREDENTIALS.cacheServerApiKey.id}:second-api-key`,
    );

    allowFirstFailure();
    await firstFailure;
    await expect(second).resolves.toBeUndefined();

    expect(
      Buffer.from(values.get(CREDENTIALS.cacheServerApiKey.id)!).toString(
        "utf8",
      ),
    ).toBe("second-api-key");
    expect(
      Buffer.from(values.get(CREDENTIALS.cacheServerSettings.id)!).toString(
        "utf8",
      ),
    ).toBe("second-headers");
    const rows = await prisma.credential.findMany({
      where: {
        id: {
          in: [
            CREDENTIALS.cacheServerApiKey.id,
            CREDENTIALS.cacheServerSettings.id,
          ],
        },
      },
    });
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.ownerId === "second")).toBe(true);
  });

  test("rolls back mixed external sets and deletes when metadata fails", async () => {
    const values = new Map<string, number[]>();
    const service = new CredentialService({
      env: { CREDENTIAL_STORAGE_TYPE: "keychain" },
      platform: "darwin",
      prisma,
      keychainModuleLoader: async () => ({
        AsyncEntry: class {
          constructor(
            readonly _service: string,
            readonly username: string,
          ) {}

          async getSecret() {
            return values.get(this.username) ?? null;
          }

          async setSecret(value: Uint8Array) {
            values.set(this.username, Array.from(value));
          }

          async deleteCredential() {
            return values.delete(this.username);
          }
        },
      }),
    });
    const bundle = apnsCertificateCredential("certificate-1");
    await service.setMany([
      {
        descriptor: CREDENTIALS.apnsCertificateCatalog,
        value: Buffer.from("old-catalog"),
      },
      { descriptor: bundle, value: Buffer.from("old-bundle") },
    ]);

    await expect(
      service.setAndDeleteMany(
        [
          {
            descriptor: CREDENTIALS.apnsCertificateCatalog,
            value: Buffer.from("new-catalog"),
          },
        ],
        [bundle],
        async () => {
          throw new Error("metadata failed");
        },
      ),
    ).rejects.toThrow("metadata failed");
    expect(
      Buffer.from(values.get(CREDENTIALS.apnsCertificateCatalog.id)!).toString(
        "utf8",
      ),
    ).toBe("old-catalog");
    expect(Buffer.from(values.get(bundle.id)!).toString("utf8")).toBe(
      "old-bundle",
    );
    expect(await prisma.credential.count()).toBe(2);
  });
});

type VaultSecret = { kind: string; ownerId: string | null; value: string };

// Serves KV v2 requests from a plain map so the service exercises the
// real Vault driver, including the folder walk adoption depends on.
function vaultBackend(
  secrets: Map<string, VaultSecret>,
  backendOptions: { denyList?: boolean } = {},
) {
  const PREFIX = "/v1/secret/data/ai-development-environment/credentials/";
  const LIST_PREFIX =
    "/v1/secret/metadata/ai-development-environment/credentials";
  const json = (statusCode: number, body: unknown = {}) => ({
    statusCode,
    body: { text: async () => JSON.stringify(body) },
  });
  type RequestOptions = { method: string; body?: string };
  const request = vi.fn(async (url: string, options: RequestOptions) => {
    const path = new URL(url);
    if (path.searchParams.get("list") === "true") {
      if (backendOptions.denyList) return json(403);
      const folder = path.pathname.slice(LIST_PREFIX.length).replace(/^\//, "");
      const children = new Set<string>();
      for (const id of secrets.keys()) {
        if (folder && !id.startsWith(`${folder}/`)) continue;
        const rest = folder ? id.slice(folder.length + 1) : id;
        const [head, ...tail] = rest.split("/");
        children.add(tail.length ? `${head}/` : head);
      }
      return children.size
        ? json(200, { data: { keys: [...children] } })
        : json(404);
    }
    if (options.method === "DELETE") {
      secrets.delete(
        decodeURIComponent(path.pathname.slice(LIST_PREFIX.length + 1)),
      );
      return json(204);
    }
    const id = decodeURIComponent(path.pathname.slice(PREFIX.length));
    if (options.method === "POST") {
      const { kind, ownerId, value } = JSON.parse(options.body!).data;
      secrets.set(id, {
        kind,
        ownerId,
        value: Buffer.from(value, "base64").toString(),
      });
      return json(204);
    }
    const secret = secrets.get(id);
    return secret
      ? json(200, {
          data: {
            data: {
              value: Buffer.from(secret.value).toString("base64"),
              version: 1,
              kind: secret.kind,
              ownerId: secret.ownerId,
            },
          },
        })
      : json(404);
  });
  return request;
}

describe("CredentialService vault backend", () => {
  let prisma: InstanceType<typeof PrismaClient>;

  beforeEach(async () => {
    resetCredentialAdoptionForTests();
    prisma = new PrismaClient({
      adapter: new PrismaBetterSqlite3({ url: ":memory:" }),
    });
    await prisma.$executeRawUnsafe(CREATE_CREDENTIAL_TABLE);
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  const env = (overrides: Record<string, string> = {}) => ({
    CREDENTIAL_STORAGE_TYPE: "vault",
    VAULT_ADDR: "https://vault.test",
    VAULT_TOKEN: "vault-token-secret",
    ...overrides,
  });

  const token = CREDENTIALS.gitlabAccessToken;
  const other = { ...token, id: "gitlab/default/another-token" };

  function tokenReads(request: ReturnType<typeof vaultBackend>) {
    return request.mock.calls.filter(
      ([url, options]) => url.endsWith(token.id) && options.method === "GET",
    );
  }

  async function vaultPair() {
    const secrets = new Map([
      [token.id, { ...token, value: "old" }],
      [other.id, { ...other, value: "other" }],
    ]);
    const request = vaultBackend(secrets);
    const build = () =>
      new CredentialService({
        env: env(),
        prisma,
        vaultRequest: request as never,
        vaultDispatcherFactory: () => ({}) as never,
      });
    const reader = build();
    const writer = build();
    await Promise.all([reader.ensureInitialized(), writer.ensureInitialized()]);
    request.mockClear();
    return { reader, writer, request, secrets };
  }

  async function pendingRead() {
    const { reader, writer, request, secrets } = await vaultPair();
    // Capture the response now, even if the secret changes before it arrives.
    const serve = request.getMockImplementation()!;
    async function pause() {
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      request.mockImplementationOnce(async (...args) => {
        const response = await serve(...args);
        started.resolve();
        await release.promise;
        return response;
      });
      const first = reader.get(token);
      await started.promise;
      return { first, release };
    }
    const pending = await pause();
    secrets.set(token.id, { ...token, value: "current" });
    return { reader, writer, request, pause, ...pending };
  }

  test("shares only pending reads after validating metadata and returns independent buffers", async () => {
    const { reader, request, first, release } = await pendingRead();
    const second = reader.getWithMetadata({ ...token });
    await expect(
      reader.get({ ...token, kind: CREDENTIALS.jiraApiToken.kind }),
    ).rejects.toMatchObject({ code: "CREDENTIAL_DATA_INVALID" });
    release.resolve();
    const [a, b] = await Promise.all([first, second]);
    expect(request).toHaveBeenCalledOnce();
    expect(a?.toString()).toBe("old");
    a!.fill(0);
    expect(b?.value.toString()).toBe("old");
    await expect(reader.getText(token)).resolves.toBe("current");
    expect(request).toHaveBeenCalledTimes(2);
  });

  test("clears a failed shared read so the next caller can recover", async () => {
    const { reader, request, first, release } = await pendingRead();
    const results = Promise.allSettled([first, reader.get(token)]);
    // An independent read lets the second caller finish its metadata lookup.
    await reader.getText(other);
    release.reject(new Error("synthetic failure"));
    expect((await results).map((result) => result.status)).toEqual([
      "rejected",
      "rejected",
    ]);
    expect(tokenReads(request)).toHaveLength(1);
    await expect(reader.getText(token)).resolves.toBe("current");
    expect(tokenReads(request)).toHaveLength(2);
  });

  test.each(["value", "metadata"])(
    "a Vault %s retry cannot read a provisional token during rollback",
    async (lookup) => {
      const { reader, writer, request } = await vaultPair();
      if (lookup === "metadata") {
        // A missing row makes isConfigured probe Vault with describe().
        await prisma.credential.delete({ where: { id: token.id } });
      }
      const started = Promise.withResolvers<void>();
      request.mockImplementationOnce(async () => {
        started.resolve();
        return { statusCode: 503, body: { text: async () => "" } };
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const read =
          lookup === "metadata"
            ? expect(reader.isConfigured(token)).resolves.toBe(false)
            : expect(reader.getText(token)).rejects.toThrow(
                "credential changed",
              );
        await started.promise;
        await vi.advanceTimersByTimeAsync(0);

        await expect(
          writer.setText(token, "provisional", async () => {
            // Let the retry wake up after the Vault POST but before rollback.
            await vi.advanceTimersByTimeAsync(250);
            throw new Error("metadata failure");
          }),
        ).rejects.toThrow("metadata failure");

        await read;
        if (lookup === "metadata") {
          await expect(
            prisma.credential.findUnique({ where: { id: token.id } }),
          ).resolves.toBeNull();
        }
        // Only the failed GET and the writer's rollback snapshot reached Vault.
        expect(tokenReads(request)).toHaveLength(2);
        await expect(reader.getText(token)).resolves.toBe("old");
      } finally {
        vi.useRealTimers();
      }
    },
  );

  test("isolates pending reads by credential ID, owner and service instance", async () => {
    const { reader, writer, request, first, release } = await pendingRead();
    const reads = await Promise.all([
      reader.getText(other),
      reader.getText({ ...token, ownerId: "another" }),
      writer.getText(token),
    ]);
    release.resolve();
    await first;
    expect(reads).toEqual(["other", "current", "current"]);
    expect(request).toHaveBeenCalledTimes(4);
  });

  test("settling an old read does not evict a pending read after rotation", async () => {
    const { reader, request, pause, first, release } = await pendingRead();
    await reader.setText(token, "rotated");
    const next = await pause();
    release.resolve();
    await first;

    const joined = reader.getText(token);
    await reader.getText(other);
    next.release.resolve();
    await next.first;
    await expect(joined).resolves.toBe("rotated");
    // Only the original read, the mutation snapshot and the new read hit Vault.
    expect(tokenReads(request)).toHaveLength(3);
  });

  test("a paused metadata probe cannot recreate a row after deletion", async () => {
    const { writer, pause, first, release } = await pendingRead();
    release.resolve();
    await first;
    // Simulate a credential held only by Vault so the next read calls describe.
    const where = { id: token.id };
    await prisma.credential.delete({ where });
    const probe = await pause();
    await writer.setAndDeleteMany([], [token]);
    probe.release.resolve();
    await expect(probe.first).resolves.toBeNull();
    await expect(prisma.credential.findUnique({ where })).resolves.toBeNull();
  });

  test.each([
    ["rotation", "rotated"],
    ["deletion", null],
    ["rollback", "current"],
  ])(
    "waits for a queued %s on another instance without joining an older read",
    async (operation, expected) => {
      const { reader, writer, request, first, release } = await pendingRead();
      const unblock = Promise.withResolvers<void>();
      const lock = withCredentialMutationLocks(
        [token.id],
        () => unblock.promise,
      );
      const entries = [{ descriptor: token, value: Buffer.from("rotated") }];
      const change =
        operation === "rotation"
          ? writer.setMany(entries)
          : operation === "deletion"
            ? writer.deleteMany([token])
            : writer.setAndDeleteMany(entries, [other], async () => {
                throw new Error("metadata failure");
              });
      await new Promise<void>((resolve) => setImmediate(resolve));
      const incoming = reader.getText(token);
      await new Promise<void>((resolve) => setImmediate(resolve));
      const whileQueued = request.mock.calls.length;
      unblock.resolve();
      await lock;
      if (operation === "rollback")
        await expect(change).rejects.toThrow("metadata failure");
      else await change;

      release.resolve();
      await expect(first).resolves.toEqual(Buffer.from("old"));
      expect(whileQueued).toBe(1);
      await expect(incoming).resolves.toBe(expected);
      // The original read, a fresh rollback snapshot and the subsequent read
      // (a missing-secret probe after deletion) must be distinct GETs.
      expect(tokenReads(request)).toHaveLength(3);
      if (operation === "rollback")
        await expect(reader.getText(other)).resolves.toBe("other");
    },
  );

  test("adopts credentials Vault already holds on a cold database", async () => {
    const request = vaultBackend(
      new Map([
        [
          CREDENTIALS.jiraApiToken.id,
          {
            kind: CREDENTIALS.jiraApiToken.kind,
            ownerId: "default",
            value: "jira-secret",
          },
        ],
      ]),
    );
    const service = new CredentialService({
      env: env(),
      prisma,
      vaultRequest: request as never,
      vaultDispatcherFactory: () => ({}) as never,
    });

    await expect(service.isConfigured(CREDENTIALS.jiraApiToken)).resolves.toBe(
      true,
    );
    await expect(service.getText(CREDENTIALS.jiraApiToken)).resolves.toBe(
      "jira-secret",
    );
    await expect(
      service.isConfigured(CREDENTIALS.githubPersonalAccessToken),
    ).resolves.toBe(false);
    await expect(service.status()).resolves.toMatchObject({
      storageType: "vault",
      readOnly: false,
      adoptedCount: 1,
      itemCount: 1,
      mismatchCount: 0,
    });
    const row = await prisma.credential.findUniqueOrThrow({
      where: { id: CREDENTIALS.jiraApiToken.id },
    });
    expect(row).toMatchObject({ storageType: "vault", payload: null });
  });

  test("reads from Vault when a row still names the previous backend", async () => {
    const settings = {
      siteUrl: "https://jira.example.test",
      email: "dev@test",
    };
    // The row an install that used database storage before Vault leaves behind.
    await prisma.credential.create({
      data: {
        id: CREDENTIALS.jiraConnectionSettings.id,
        kind: CREDENTIALS.jiraConnectionSettings.kind,
        ownerId: "default",
        storageType: "database",
        payload: Uint8Array.from(Buffer.from("superseded-ciphertext")),
        encrypted: true,
        encryptionVersion: 1,
        keyFingerprint: "old-key",
        updatedAt: new Date(),
      },
    });
    const request = vaultBackend(
      new Map([
        [
          CREDENTIALS.jiraConnectionSettings.id,
          {
            kind: CREDENTIALS.jiraConnectionSettings.kind,
            ownerId: "default",
            value: encodeJsonCredential(settings).toString("utf8"),
          },
        ],
      ]),
    );
    const service = new CredentialService({
      env: env(),
      prisma,
      vaultRequest: request as never,
      vaultDispatcherFactory: () => ({}) as never,
    });

    await expect(
      service.getJson(CREDENTIALS.jiraConnectionSettings),
    ).resolves.toEqual(settings);
    await expect(
      service.isConfigured(CREDENTIALS.jiraConnectionSettings),
    ).resolves.toBe(true);
    await expect(service.status()).resolves.toMatchObject({
      state: "READY",
      mismatchCount: 0,
      adoptedCount: 1,
      warnings: [],
    });
    expect(
      await prisma.credential.findUniqueOrThrow({
        where: { id: CREDENTIALS.jiraConnectionSettings.id },
      }),
    ).toMatchObject({
      storageType: "vault",
      payload: null,
      encrypted: false,
      encryptionVersion: null,
      keyFingerprint: null,
    });
  });

  test("still requires re-entry when Vault does not hold the credential", async () => {
    await prisma.credential.create({
      data: {
        id: CREDENTIALS.jiraConnectionSettings.id,
        kind: CREDENTIALS.jiraConnectionSettings.kind,
        ownerId: "default",
        storageType: "database",
        payload: Uint8Array.from(Buffer.from("superseded-ciphertext")),
        encrypted: true,
        updatedAt: new Date(),
      },
    });
    const service = new CredentialService({
      env: env(),
      prisma,
      vaultRequest: vaultBackend(new Map()) as never,
      vaultDispatcherFactory: () => ({}) as never,
    });

    await expect(
      service.getJson(CREDENTIALS.jiraConnectionSettings),
    ).rejects.toMatchObject({ code: "BACKEND_MISMATCH" });
    await expect(service.status()).resolves.toMatchObject({
      state: "WARNING",
      mismatchCount: 1,
      adoptedCount: 0,
    });
  });

  test("lazily adopts an explicitly requested dynamic credential", async () => {
    const descriptor = apnsCertificateCredential("certificate-7");
    const value = { p12Base64: "bundle", passphrase: "passphrase" };
    const request = vaultBackend(
      new Map([
        [
          descriptor.id,
          {
            kind: descriptor.kind,
            ownerId: descriptor.ownerId ?? null,
            value: encodeJsonCredential(value).toString("utf8"),
          },
        ],
      ]),
      { denyList: true },
    );
    const service = new CredentialService({
      env: env(),
      prisma,
      vaultRequest: request as never,
      vaultDispatcherFactory: () => ({}) as never,
    });

    await expect(service.getJson(descriptor)).resolves.toEqual(value);
    await expect(
      prisma.credential.findUniqueOrThrow({ where: { id: descriptor.id } }),
    ).resolves.toMatchObject({
      kind: descriptor.kind,
      ownerId: descriptor.ownerId,
      storageType: "vault",
    });
  });

  test("refuses to change credentials on a read-only install", async () => {
    const request = vaultBackend(
      new Map([
        [
          CREDENTIALS.jiraApiToken.id,
          {
            kind: CREDENTIALS.jiraApiToken.kind,
            ownerId: "default",
            value: "jira-secret",
          },
        ],
      ]),
    );
    const service = new CredentialService({
      env: env({ CREDENTIAL_VAULT_READ_ONLY: "true" }),
      prisma,
      vaultRequest: request as never,
      vaultDispatcherFactory: () => ({}) as never,
    });

    await expect(service.getText(CREDENTIALS.jiraApiToken)).resolves.toBe(
      "jira-secret",
    );
    await expect(service.assertWritable()).rejects.toMatchObject({
      code: "CREDENTIAL_STORE_READ_ONLY",
    });
    await expect(
      service.setText(CREDENTIALS.jiraApiToken, "replacement"),
    ).rejects.toMatchObject({ code: "CREDENTIAL_STORE_READ_ONLY" });
    await expect(
      service.delete(CREDENTIALS.jiraApiToken),
    ).rejects.toMatchObject({ code: "CREDENTIAL_STORE_READ_ONLY" });
    await expect(service.status()).resolves.toMatchObject({ readOnly: true });
    expect(
      request.mock.calls.every(([, options]) => options.method === "GET"),
    ).toBe(true);
    await expect(service.getText(CREDENTIALS.jiraApiToken)).resolves.toBe(
      "jira-secret",
    );
  });

  test("runs one adoption pass no matter how many services are constructed", async () => {
    const request = vaultBackend(
      new Map([
        [
          CREDENTIALS.jiraApiToken.id,
          {
            kind: CREDENTIALS.jiraApiToken.kind,
            ownerId: "default",
            value: "jira-secret",
          },
        ],
      ]),
    );
    const build = () =>
      new CredentialService({
        env: env(),
        prisma,
        vaultRequest: request as never,
        vaultDispatcherFactory: () => ({}) as never,
      });

    await Promise.all([
      build().isConfigured(CREDENTIALS.jiraApiToken),
      build().isConfigured(CREDENTIALS.jiraApiToken),
      build().list(),
    ]);

    const listCalls = request.mock.calls.filter(([url]) =>
      String(url).includes("list=true"),
    );
    expect(listCalls.length).toBeGreaterThan(0);
    const rootListCalls = listCalls.filter(([url]) =>
      String(url).endsWith("credentials?list=true"),
    );
    expect(rootListCalls).toHaveLength(1);
  });
});
