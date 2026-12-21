import "server-only";

import { getPrismaClient } from "@/data/prisma-client";
import type { Credential, PrismaClient } from "@/generated/prisma/client";

import { adoptExternalCredentials, type AdoptionResult } from "./adoption";
import {
  readCredentialStoreConfig,
  type CredentialStoreConfig,
  type CredentialStoreConfigResult,
  type CredentialEnvironment,
} from "./config";
import { DatabaseCredentialDriver } from "./database-driver";
import { CredentialStoreOperationError, type CredentialDriver } from "./driver";
import {
  withCredentialMutationLocks,
  withCredentialRead,
} from "./mutation-locks";
import {
  KeychainCredentialDriver,
  type KeychainModuleLoader,
} from "./keychain-driver";
import type {
  CredentialDescriptor,
  CredentialMetadataView,
  CredentialMutation,
  CredentialProtection,
  CredentialStorageType,
  CredentialStoreIssue,
  CredentialStoreStatusView,
} from "./types";
import {
  credentialOwnerFeature,
  decodeJsonCredential,
  encodeJsonCredential,
} from "./types";
import {
  VaultCredentialDriver,
  type VaultDispatcherFactory,
  type VaultRequest,
} from "./vault-driver";

type CredentialWithMetadata = {
  value: Buffer;
  createdAt: Date;
  updatedAt: Date;
};

type CredentialServiceOptions = {
  env?: CredentialEnvironment;
  platform?: NodeJS.Platform;
  prisma?: PrismaClient;
  prismaFactory?: () => Promise<PrismaClient>;
  keychainModuleLoader?: KeychainModuleLoader;
  vaultRequest?: VaultRequest;
  vaultDispatcherFactory?: VaultDispatcherFactory;
};

function knownStorageType(value: string): CredentialStorageType | "unknown" {
  return value === "database" || value === "vault" || value === "keychain"
    ? value
    : "unknown";
}

function protection(record: {
  storageType: string;
  encrypted: boolean;
}): CredentialProtection {
  if (record.storageType === "vault") return "VAULT";
  if (record.storageType === "keychain") return "KEYCHAIN";
  return record.encrypted ? "ENCRYPTED" : "PLAINTEXT";
}

// Refuse before any backend call, lock, or transaction so a read-only install cannot half
// apply a settings save.
function assertWritable(driver: CredentialDriver): void {
  if (!driver.readOnly) return;
  throw new CredentialStoreOperationError(
    `Credential storage is read-only; ${driver.storageType} credentials cannot be changed from this install`,
    "CREDENTIAL_STORE_READ_ONLY",
  );
}

function uniqueIssues(issues: CredentialStoreIssue[]): CredentialStoreIssue[] {
  const seen = new Set<string>();
  return issues.filter((entry) => {
    const key = `${entry.code}:${entry.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Nine feature services each construct their own CredentialService, so memoizing adoption
// on the instance would run the pass once per service. Key it by the resolved backend
// instead, which keeps it to a single pass per process and per configuration.
const adoptionPasses = new Map<string, Promise<AdoptionResult>>();

function adoptionKey(config: CredentialStoreConfig): string {
  if (config.storageType !== "vault") return config.storageType;
  return [
    config.storageType,
    config.address.toString(),
    config.namespace ?? "",
    config.mount,
    config.pathPrefix,
  ].join("|");
}

export function resetCredentialAdoptionForTests(): void {
  adoptionPasses.clear();
}

export class CredentialService {
  private readonly env: CredentialEnvironment;
  private readonly platform: NodeJS.Platform;
  private readonly configResult: CredentialStoreConfigResult;
  private readonly prismaFactory: () => Promise<PrismaClient>;
  private prismaPromise: Promise<PrismaClient> | null = null;
  private driverPromise: Promise<CredentialDriver> | null = null;
  private readonly pendingVaultReads = new Map<
    string,
    { promise: Promise<Buffer | null>; isCurrent: () => boolean }
  >();
  private initializationPromise: Promise<void> | null = null;
  private runtimeIssue: CredentialStoreIssue | null = null;
  private adoptionIssue: CredentialStoreIssue | null = null;
  private adoptedCount = 0;
  private readonly keychainModuleLoader?: KeychainModuleLoader;
  private readonly vaultRequest?: VaultRequest;
  private readonly vaultDispatcherFactory?: VaultDispatcherFactory;

  constructor(options: CredentialServiceOptions = {}) {
    this.env = options.env ?? process.env;
    this.platform = options.platform ?? process.platform;
    this.configResult = readCredentialStoreConfig(this.env, this.platform);
    this.prismaFactory = options.prisma
      ? async () => options.prisma!
      : (options.prismaFactory ?? getPrismaClient);
    this.keychainModuleLoader = options.keychainModuleLoader;
    this.vaultRequest = options.vaultRequest;
    this.vaultDispatcherFactory = options.vaultDispatcherFactory;
  }

  private prisma(): Promise<PrismaClient> {
    return (this.prismaPromise ??= this.prismaFactory());
  }

  private configurationError(): Error | null {
    const first = this.configResult.errors[0];
    return first
      ? new Error(`Credential storage is not configured: ${first.message}`)
      : null;
  }

  private async createDriver(
    config: CredentialStoreConfig,
  ): Promise<CredentialDriver> {
    if (config.storageType === "database") {
      return new DatabaseCredentialDriver(await this.prisma(), config);
    }
    if (config.storageType === "vault") {
      return new VaultCredentialDriver(
        config,
        this.vaultRequest,
        this.vaultDispatcherFactory,
      );
    }
    return new KeychainCredentialDriver(config, this.keychainModuleLoader);
  }

  private driver(): Promise<CredentialDriver> {
    if (!this.driverPromise) {
      this.driverPromise = (async () => {
        const configurationError = this.configurationError();
        if (configurationError) throw configurationError;
        if (!this.configResult.config) {
          throw new Error("Credential storage is not configured");
        }
        return this.createDriver(this.configResult.config);
      })();
    }
    return this.driverPromise;
  }

  async ensureInitialized(): Promise<void> {
    if (!this.initializationPromise) {
      this.initializationPromise = (async () => {
        const driver = await this.driver();
        await driver.initialize();
        await this.adopt(driver);
      })().catch((error: unknown) => {
        if (this.configResult.errors.length === 0) {
          this.runtimeIssue = this.issueForInitializationError(error);
        }
        throw error;
      });
    }
    return this.initializationPromise;
  }

  private async adopt(driver: CredentialDriver): Promise<void> {
    const config = this.configResult.config;
    if (!config || !driver.describe) return;
    const key = adoptionKey(config);
    let pass = adoptionPasses.get(key);
    if (!pass) {
      // Register the pass in the same tick it is created. Resolving Prisma first would let
      // every concurrently constructed service race past the lookup and adopt in parallel.
      pass = (async () =>
        adoptExternalCredentials(await this.prisma(), driver))();
      adoptionPasses.set(key, pass);
    }
    const result = await pass;
    // A repointed row is the backend's copy taking over from a stale one, so it is
    // reported alongside the rows adopted outright.
    this.adoptedCount = result.adopted + result.repointed;
    this.adoptionIssue = result.issue;
  }

  private issueForInitializationError(error: unknown): CredentialStoreIssue {
    if (error instanceof CredentialStoreOperationError) {
      return { code: error.code, message: error.message };
    }
    if (this.configResult.storageType === "vault") {
      return {
        code: "VAULT_CONFIGURATION_INVALID",
        message: "Vault TLS configuration could not be initialized",
      };
    }
    return {
      code: "CREDENTIAL_STORE_UNAVAILABLE",
      message:
        error instanceof Error
          ? error.message
          : "Credential storage could not be initialized",
    };
  }

  private async requireCurrentDriver(): Promise<CredentialDriver> {
    await this.ensureInitialized();
    return this.driver();
  }

  private async recordForDescriptor(
    driver: CredentialDriver,
    descriptor: CredentialDescriptor,
    isCurrent?: () => boolean,
  ): Promise<Credential | null> {
    const prisma = await this.prisma();
    let record = await prisma.credential.findUnique({
      where: { id: descriptor.id },
    });
    if (!driver.describe || isCurrent?.() === false) return record;
    // A row this backend already owns is authoritative. Anything else — no row, or a row
    // left behind by the backend this install used to be configured for — is decided by
    // the configured backend, the only one a read can reach.
    if (record && record.storageType === driver.storageType) return record;

    const described = await driver.describe(descriptor.id, isCurrent);
    // A queued deletion or rollback supersedes the probe. Let the reader
    // recheck metadata before it can recreate a row for a removed secret.
    if (isCurrent?.() === false) return record;
    // Without a secret in the configured backend there is nothing to repoint the row to,
    // so a stale row stays as it is and reports the mismatch to its caller.
    if (!described) return record;
    if (
      described.kind !== descriptor.kind ||
      described.ownerId !== (descriptor.ownerId ?? null)
    ) {
      throw new CredentialStoreOperationError(
        `Credential ${descriptor.id} has unexpected backend metadata`,
        "CREDENTIAL_DATA_INVALID",
      );
    }
    await withCredentialMutationLocks([descriptor.id], async () => {
      await prisma.credential.upsert({
        where: { id: descriptor.id },
        create: {
          id: descriptor.id,
          kind: descriptor.kind,
          ownerId: descriptor.ownerId ?? null,
          storageType: driver.storageType,
          payload: null,
          encrypted: false,
        },
        // Repointing takes the metadata just verified against the backend and drops the
        // payload columns with the abandoned copy they described.
        update: {
          kind: descriptor.kind,
          ownerId: descriptor.ownerId ?? null,
          storageType: driver.storageType,
          payload: null,
          encrypted: false,
          encryptionVersion: null,
          nonce: null,
          authTag: null,
          keyFingerprint: null,
        },
      });
    });
    record = await prisma.credential.findUnique({
      where: { id: descriptor.id },
    });
    return record;
  }

  // Mutation snapshots bypass this path and always call the driver directly.
  private async readVaultValue(
    driver: CredentialDriver,
    descriptor: CredentialDescriptor,
    isCurrent: () => boolean,
  ): Promise<Buffer | null> {
    const key = JSON.stringify([
      descriptor.id,
      descriptor.kind,
      descriptor.ownerId ?? null,
    ]);
    let pending = this.pendingVaultReads.get(key);
    if (!pending?.isCurrent()) {
      const promise = driver.get(descriptor, isCurrent).finally(() => {
        if (this.pendingVaultReads.get(key)?.promise === promise) {
          this.pendingVaultReads.delete(key);
        }
      });
      pending = { promise, isCurrent };
      this.pendingVaultReads.set(key, pending);
    }
    const value = await pending.promise;
    return value && Buffer.from(value);
  }

  async getWithMetadata(
    descriptor: CredentialDescriptor,
  ): Promise<CredentialWithMetadata | null> {
    const driver = await this.requireCurrentDriver();
    if (driver.storageType === "vault") {
      return withCredentialRead([descriptor.id], (isCurrent) =>
        this.readWithMetadata(driver, descriptor, isCurrent),
      );
    }
    return this.readWithMetadata(driver, descriptor);
  }

  private async readWithMetadata(
    driver: CredentialDriver,
    descriptor: CredentialDescriptor,
    isCurrent?: () => boolean,
  ): Promise<CredentialWithMetadata | null> {
    const record = await this.recordForDescriptor(
      driver,
      descriptor,
      isCurrent,
    );
    // A write queued during the metadata lookup can change or remove the row.
    if (isCurrent?.() === false) return this.getWithMetadata(descriptor);
    if (!record) return null;
    if (record.kind !== descriptor.kind) {
      throw new CredentialStoreOperationError(
        `Credential ${descriptor.id} has unexpected kind metadata`,
        "CREDENTIAL_DATA_INVALID",
      );
    }
    if (record.storageType !== driver.storageType) {
      throw new CredentialStoreOperationError(
        `Credential ${descriptor.id} was stored in ${record.storageType} and ${driver.storageType} does not hold it; re-enter it for ${driver.storageType} storage`,
        "BACKEND_MISMATCH",
      );
    }
    const value =
      driver instanceof DatabaseCredentialDriver
        ? driver.getFromRecord(descriptor, record)
        : isCurrent
          ? await this.readVaultValue(driver, descriptor, isCurrent)
          : await driver.get(descriptor);
    if (!value) {
      throw new Error(
        `Credential ${descriptor.id} is missing from ${driver.storageType}; re-enter it in its owning settings form`,
      );
    }
    return { value, createdAt: record.createdAt, updatedAt: record.updatedAt };
  }

  async get(descriptor: CredentialDescriptor): Promise<Buffer | null> {
    return (await this.getWithMetadata(descriptor))?.value ?? null;
  }

  async getText(descriptor: CredentialDescriptor): Promise<string | null> {
    const value = await this.get(descriptor);
    return value ? value.toString("utf8") : null;
  }

  async getJson<T>(descriptor: CredentialDescriptor): Promise<T | null> {
    const value = await this.get(descriptor);
    return value ? decodeJsonCredential<T>(value) : null;
  }

  async getJsonWithMetadata<T>(descriptor: CredentialDescriptor): Promise<{
    value: T;
    createdAt: Date;
    updatedAt: Date;
  } | null> {
    const result = await this.getWithMetadata(descriptor);
    return result
      ? {
          value: decodeJsonCredential<T>(result.value),
          createdAt: result.createdAt,
          updatedAt: result.updatedAt,
        }
      : null;
  }

  async getValidatedJson<T>(
    descriptor: CredentialDescriptor,
    validate: (value: unknown) => T,
  ): Promise<T | null> {
    const value = await this.getJson<unknown>(descriptor);
    return value === null ? null : validate(value);
  }

  async getValidatedJsonWithMetadata<T>(
    descriptor: CredentialDescriptor,
    validate: (value: unknown) => T,
  ): Promise<{
    value: T;
    createdAt: Date;
    updatedAt: Date;
  } | null> {
    const stored = await this.getJsonWithMetadata<unknown>(descriptor);
    return stored ? { ...stored, value: validate(stored.value) } : null;
  }

  // Adoption runs during initialization, so a credential that only exists in the external
  // backend is invisible to a caller that reads metadata without initializing first. The
  // failure is swallowed to keep this a non-throwing probe; after the first call the
  // memoized promise is already settled.
  private async ensureInitializedForRead(): Promise<void> {
    await this.ensureInitialized().catch(() => {});
  }

  async isConfigured(descriptor: CredentialDescriptor): Promise<boolean> {
    await this.ensureInitializedForRead();
    let record;
    try {
      const driver = await this.driver();
      record =
        driver.storageType === "vault"
          ? await withCredentialRead([descriptor.id], (isCurrent) =>
              this.recordForDescriptor(driver, descriptor, isCurrent),
            )
          : await this.recordForDescriptor(driver, descriptor);
    } catch {
      return false;
    }
    return Boolean(
      record &&
      record.kind === descriptor.kind &&
      record.storageType === this.configResult.storageType,
    );
  }

  /**
   * Fails before a feature mutates a remote system when that mutation must be
   * followed by a credential write. The write methods repeat this check so the
   * preflight is not a substitute for enforcement at the storage boundary.
   */
  async assertWritable(): Promise<void> {
    assertWritable(await this.requireCurrentDriver());
  }

  async set(
    descriptor: CredentialDescriptor,
    value: Uint8Array,
    mutation?: CredentialMutation,
  ): Promise<void> {
    await this.setMany([{ descriptor, value }], mutation);
  }

  async setMany(
    entries: Array<{
      descriptor: CredentialDescriptor;
      value: Uint8Array;
    }>,
    mutation?: CredentialMutation,
  ): Promise<void> {
    const ids = entries.map((entry) => entry.descriptor.id);
    if (new Set(ids).size !== ids.length) {
      throw new Error("Credential writes must use unique IDs");
    }
    const driver = await this.requireCurrentDriver();
    assertWritable(driver);
    const prisma = await this.prisma();
    await withCredentialMutationLocks(ids, async () => {
      if (driver instanceof DatabaseCredentialDriver) {
        await prisma.$transaction(async (transaction) => {
          for (const entry of entries) {
            await driver.setInTransaction(
              transaction,
              entry.descriptor,
              entry.value,
            );
          }
          await mutation?.(transaction);
        });
        return;
      }

      const previous = new Map<string, Buffer | null>();
      for (const entry of entries) {
        previous.set(entry.descriptor.id, await driver.get(entry.descriptor));
      }
      const attempted: typeof entries = [];
      try {
        for (const entry of entries) {
          attempted.push(entry);
          await driver.set(entry.descriptor, entry.value);
        }
        await prisma.$transaction(async (transaction) => {
          for (const { descriptor } of entries) {
            await transaction.credential.upsert({
              where: { id: descriptor.id },
              create: {
                id: descriptor.id,
                kind: descriptor.kind,
                ownerId: descriptor.ownerId ?? null,
                storageType: driver.storageType,
              },
              update: {
                kind: descriptor.kind,
                ownerId: descriptor.ownerId ?? null,
                storageType: driver.storageType,
                payload: null,
                encrypted: false,
                encryptionVersion: null,
                nonce: null,
                authTag: null,
                keyFingerprint: null,
              },
            });
          }
          await mutation?.(transaction);
        });
      } catch (error) {
        try {
          for (const entry of attempted.reverse()) {
            const oldValue = previous.get(entry.descriptor.id);
            if (oldValue) await driver.set(entry.descriptor, oldValue);
            else await driver.delete(entry.descriptor);
          }
        } catch {
          throw new Error(
            `Credential metadata could not be saved and the ${driver.storageType} rollback also failed; re-enter the affected credentials`,
            { cause: error },
          );
        }
        throw error;
      }
    });
  }

  async setAndDeleteMany(
    entries: Array<{
      descriptor: CredentialDescriptor;
      value: Uint8Array;
    }>,
    descriptors: CredentialDescriptor[],
    mutation?: CredentialMutation,
  ): Promise<void> {
    const ids = [
      ...entries.map(({ descriptor }) => descriptor.id),
      ...descriptors.map(({ id }) => id),
    ];
    if (new Set(ids).size !== ids.length) {
      throw new Error("Credential changes must use unique IDs");
    }
    const driver = await this.requireCurrentDriver();
    assertWritable(driver);
    const prisma = await this.prisma();
    await withCredentialMutationLocks(ids, async () => {
      if (driver instanceof DatabaseCredentialDriver) {
        await prisma.$transaction(async (transaction) => {
          for (const entry of entries) {
            await driver.setInTransaction(
              transaction,
              entry.descriptor,
              entry.value,
            );
          }
          for (const descriptor of descriptors) {
            await driver.deleteInTransaction(transaction, descriptor);
          }
          await mutation?.(transaction);
        });
        return;
      }

      const deleteRecords = await prisma.credential.findMany({
        where: { id: { in: descriptors.map(({ id }) => id) } },
        select: { id: true, kind: true, storageType: true },
      });
      const descriptorById = new Map(
        descriptors.map((descriptor) => [descriptor.id, descriptor]),
      );
      for (const record of deleteRecords) {
        const descriptor = descriptorById.get(record.id)!;
        if (
          record.kind !== descriptor.kind ||
          record.storageType !== driver.storageType
        ) {
          throw new CredentialStoreOperationError(
            `Credential ${descriptor.id} has unexpected backend metadata`,
            "CREDENTIAL_DATA_INVALID",
          );
        }
      }

      const previousSets = new Map<string, Buffer | null>();
      const previousDeletes = new Map<string, Buffer | null>();
      for (const { descriptor } of entries) {
        previousSets.set(descriptor.id, await driver.get(descriptor));
      }
      for (const descriptor of descriptors) {
        previousDeletes.set(descriptor.id, await driver.get(descriptor));
      }
      const attemptedSets: typeof entries = [];
      const attemptedDeletes: CredentialDescriptor[] = [];
      try {
        for (const entry of entries) {
          attemptedSets.push(entry);
          await driver.set(entry.descriptor, entry.value);
        }
        for (const descriptor of descriptors) {
          attemptedDeletes.push(descriptor);
          await driver.delete(descriptor);
        }
        await prisma.$transaction(async (transaction) => {
          for (const { descriptor } of entries) {
            await transaction.credential.upsert({
              where: { id: descriptor.id },
              create: {
                id: descriptor.id,
                kind: descriptor.kind,
                ownerId: descriptor.ownerId ?? null,
                storageType: driver.storageType,
              },
              update: {
                kind: descriptor.kind,
                ownerId: descriptor.ownerId ?? null,
                storageType: driver.storageType,
                payload: null,
                encrypted: false,
                encryptionVersion: null,
                nonce: null,
                authTag: null,
                keyFingerprint: null,
              },
            });
          }
          await transaction.credential.deleteMany({
            where: { id: { in: deleteRecords.map(({ id }) => id) } },
          });
          await mutation?.(transaction);
        });
      } catch (error) {
        try {
          for (const descriptor of attemptedDeletes.reverse()) {
            const value = previousDeletes.get(descriptor.id);
            if (value) await driver.set(descriptor, value);
          }
          for (const entry of attemptedSets.reverse()) {
            const value = previousSets.get(entry.descriptor.id);
            if (value) await driver.set(entry.descriptor, value);
            else await driver.delete(entry.descriptor);
          }
        } catch {
          throw new Error(
            `Credential metadata could not be saved and the ${driver.storageType} rollback also failed; re-enter the affected credentials`,
            { cause: error },
          );
        }
        throw error;
      }
    });
  }

  async setText(
    descriptor: CredentialDescriptor,
    value: string,
    mutation?: CredentialMutation,
  ): Promise<void> {
    await this.set(descriptor, Buffer.from(value, "utf8"), mutation);
  }

  async setJson<T>(
    descriptor: CredentialDescriptor,
    value: T,
    mutation?: CredentialMutation,
  ): Promise<void> {
    await this.set(descriptor, encodeJsonCredential(value), mutation);
  }

  private async driverForRecordedStorage(
    storageType: Exclude<CredentialStorageType, "database">,
  ): Promise<CredentialDriver> {
    if (
      this.configResult.errors.length === 0 &&
      this.configResult.config?.storageType === storageType
    ) {
      const current = await this.driver();
      await current.initialize();
      return current;
    }
    const result = readCredentialStoreConfig(
      { ...this.env, CREDENTIAL_STORAGE_TYPE: storageType },
      this.platform,
    );
    if (!result.config || result.errors.length) {
      throw new Error(
        `Cannot delete the credential from its recorded ${storageType} backend: ${
          result.errors[0]?.message ?? "backend configuration is unavailable"
        }`,
      );
    }
    const driver = await this.createDriver(result.config);
    await driver.initialize();
    return driver;
  }

  private clearRecoverableDatabaseInitializationIssue(): void {
    if (
      this.runtimeIssue?.code === "CREDENTIAL_KEY_MISMATCH" ||
      this.runtimeIssue?.code === "CREDENTIAL_DATA_INVALID"
    ) {
      this.initializationPromise = null;
      this.runtimeIssue = null;
    }
  }

  async delete(
    descriptor: CredentialDescriptor,
    mutation?: CredentialMutation,
  ): Promise<void> {
    await this.deleteMany([descriptor], mutation);
  }

  async deleteMany(
    descriptors: CredentialDescriptor[],
    mutation?: CredentialMutation,
  ): Promise<void> {
    const ids = descriptors.map((descriptor) => descriptor.id);
    if (new Set(ids).size !== ids.length) {
      throw new Error("Credential deletes must use unique IDs");
    }
    const prisma = await this.prisma();
    await withCredentialMutationLocks(ids, async () => {
      const records = await prisma.credential.findMany({
        where: { id: { in: ids } },
        select: { id: true, kind: true, storageType: true },
      });
      if (!records.length) {
        if (mutation) await prisma.$transaction(mutation);
        return;
      }
      const descriptorById = new Map(
        descriptors.map((descriptor) => [descriptor.id, descriptor]),
      );
      const external: Array<{
        descriptor: CredentialDescriptor;
        driver: CredentialDriver;
        previous: Buffer | null;
      }> = [];
      for (const record of records) {
        const descriptor = descriptorById.get(record.id)!;
        if (record.kind !== descriptor.kind) {
          throw new CredentialStoreOperationError(
            `Credential ${descriptor.id} has unexpected kind metadata`,
            "CREDENTIAL_DATA_INVALID",
          );
        }
        const recordedStorage = knownStorageType(record.storageType);
        if (recordedStorage === "unknown") {
          throw new CredentialStoreOperationError(
            `Credential ${descriptor.id} has an unknown backend`,
            "CREDENTIAL_DATA_INVALID",
          );
        }
        // Database rows are deleted directly below; their payload never needs to be read or
        // decrypted, so a missing, mismatched, or malformed key must not block this path.
        if (recordedStorage === "database") continue;
        const driver = await this.driverForRecordedStorage(recordedStorage);
        assertWritable(driver);
        external.push({
          descriptor,
          driver,
          previous: await driver.get(descriptor),
        });
      }
      const deleted: typeof external = [];
      try {
        for (const entry of external) {
          deleted.push(entry);
          await entry.driver.delete(entry.descriptor);
        }
        await prisma.$transaction(async (transaction) => {
          await transaction.credential.deleteMany({
            where: { id: { in: records.map((record) => record.id) } },
          });
          await mutation?.(transaction);
        });
      } catch (error) {
        try {
          for (const entry of deleted.reverse()) {
            if (entry.previous) {
              await entry.driver.set(entry.descriptor, entry.previous);
            }
          }
        } catch {
          throw new Error(
            "Credential metadata could not be deleted and an external-backend rollback also failed; re-enter the affected credentials",
            { cause: error },
          );
        }
        throw error;
      }
      if (records.some((record) => record.storageType === "database")) {
        this.clearRecoverableDatabaseInitializationIssue();
      }
    });
  }

  async list(): Promise<CredentialMetadataView[]> {
    await this.ensureInitializedForRead();
    const rows = await (
      await this.prisma()
    ).credential.findMany({
      select: {
        id: true,
        kind: true,
        ownerId: true,
        storageType: true,
        encrypted: true,
        createdAt: true,
        updatedAt: true,
      },
      orderBy: [{ kind: "asc" }, { id: "asc" }],
    });
    return rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      ownerId: row.ownerId,
      ownerFeature: credentialOwnerFeature(row.kind),
      storageType: knownStorageType(row.storageType),
      protection: protection(row),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    }));
  }

  async status(): Promise<CredentialStoreStatusView> {
    try {
      await this.ensureInitialized();
    } catch {
      // The status endpoint reports initialization errors without taking down the app.
    }
    const rows = await (
      await this.prisma()
    ).credential.findMany({
      select: { storageType: true, encrypted: true },
    });
    const mismatchCount = rows.filter(
      (row) => row.storageType !== this.configResult.storageType,
    ).length;
    const mismatchIssue: CredentialStoreIssue[] = mismatchCount
      ? [
          {
            code: "BACKEND_MISMATCH",
            message: `${mismatchCount} credential item${
              mismatchCount === 1 ? " was" : "s were"
            } stored with another backend and must be re-entered`,
          },
        ]
      : [];
    const warnings = uniqueIssues([
      ...this.configResult.warnings,
      ...this.configResult.errors,
      ...(this.runtimeIssue ? [this.runtimeIssue] : []),
      ...(this.adoptionIssue ? [this.adoptionIssue] : []),
      ...mismatchIssue,
    ]);
    const hasError =
      this.configResult.errors.length > 0 || Boolean(this.runtimeIssue);
    // Database storage is always encrypted now that the key is derived from the
    // mandatory APP_SECRET; PLAINTEXT is no longer reachable.
    const encryptionState = hasError
      ? ("ERROR" as const)
      : this.configResult.storageType === "database"
        ? ("ENCRYPTED" as const)
        : ("EXTERNAL" as const);
    return {
      storageType: this.configResult.storageType,
      state: hasError ? "ERROR" : warnings.length ? "WARNING" : "READY",
      encryptionState,
      details: this.configResult.details,
      itemCount: rows.length,
      mismatchCount,
      readOnly:
        this.configResult.config?.storageType === "vault" &&
        this.configResult.config.readOnly,
      adoptedCount: this.adoptedCount,
      warnings,
    };
  }
}

export type CredentialRecordForTests = Credential;
