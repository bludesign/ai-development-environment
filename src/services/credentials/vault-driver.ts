import { readFile } from "node:fs/promises";

import { Agent, request, type Dispatcher } from "undici";

import type { VaultCredentialStoreConfig } from "./config";
import {
  CredentialStoreOperationError,
  type AdoptableCredential,
  type CredentialDriver,
} from "./driver";
import {
  CREDENTIAL_KINDS,
  type CredentialDescriptor,
  type CredentialKind,
} from "./types";

const VAULT_REQUEST_TIMEOUT_MS = 10_000;
const VAULT_READ_BUDGET_MS = 12_000;
const VAULT_MAX_READ_ATTEMPTS = 2;
const TRANSIENT_CODES = [
  "ETIMEDOUT",
  "ECONNRESET",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
];
const RETRYABLE_READ_FAILURES = new Set([
  ...TRANSIENT_CODES,
  "TIMEOUT",
  "HTTP 502",
  "HTTP 503",
  "HTTP 504",
]);
const SAFE_TRANSPORT_CODES = new Set([
  ...TRANSIENT_CODES,
  "UND_ERR_RES_EXCEEDED_MAX_SIZE",
  "ENOTFOUND",
  "ECONNREFUSED",
  "CERT_HAS_EXPIRED",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
]);

// A supported 20 MiB p12 is base64-encoded by its owning JSON credential and then again
// for Vault storage. Keep enough headroom for both expansions and Vault's response envelope.
const VAULT_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
// Credential IDs are three segments deep. Cap the KV metadata walk anyway so a shared or
// hostile mount cannot stall startup, and stop enumerating well before memory is a concern.
const VAULT_MAX_LIST_DEPTH = 4;
const VAULT_MAX_LIST_ENTRIES = 500;

const KNOWN_KINDS = new Set<string>(Object.values(CREDENTIAL_KINDS));

type VaultPayload = {
  value: string;
  kind: CredentialKind;
  ownerId: string | null;
};

export type VaultRequest = typeof request;
export type VaultDispatcherFactory = (
  options: ConstructorParameters<typeof Agent>[0],
) => Dispatcher;

function encodePath(value: string): string {
  return value.split("/").map(encodeURIComponent).join("/");
}

// Credential IDs are `{feature}/{ownerId}/{name}`. Entries written before the payload
// carried an explicit ownerId still recover it from that shape.
function ownerIdFromPath(credentialId: string): string | null {
  const segments = credentialId.split("/");
  return segments.length >= 3 ? segments[1] : null;
}

function parseVaultPayload(
  body: string,
  credentialId: string,
): VaultPayload | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  const data = (parsed as { data?: { data?: Record<string, unknown> } } | null)
    ?.data?.data;
  const value = data?.value;
  const kind = data?.kind;
  if (
    !data ||
    typeof value !== "string" ||
    data.version !== 1 ||
    typeof kind !== "string" ||
    !KNOWN_KINDS.has(kind)
  ) {
    return null;
  }
  const ownerId = data.ownerId;
  return {
    value,
    kind: kind as CredentialKind,
    ownerId:
      typeof ownerId === "string" && ownerId
        ? ownerId
        : ownerId === null
          ? null
          : ownerIdFromPath(credentialId),
  };
}

// Only fixed categories may reach Action Center. A DOMException's numeric
// code (including 23) is not enough to identify a timeout.
function transportFailure(error: unknown, signal: AbortSignal): string {
  if (signal.aborted) return "TIMEOUT";
  for (let depth = 0; depth < 2; depth++) {
    if (!error || typeof error !== "object") break;
    const { name, code, cause } = error as NodeJS.ErrnoException;
    if (
      name === "AbortError" ||
      code === "ABORT_ERR" ||
      code === "UND_ERR_ABORT" ||
      code === "UND_ERR_ABORTED"
    ) {
      return "ABORTED";
    }
    if (name === "TimeoutError") return "TIMEOUT";
    if (typeof code === "string") {
      return SAFE_TRANSPORT_CODES.has(code) ? code : "UNKNOWN";
    }
    error = cause;
  }
  return "UNKNOWN";
}

type VaultRequestOptions = { method: "GET" | "POST" | "DELETE"; body?: string };
type VaultResponse = { statusCode: number; body: string };

export class VaultCredentialDriver implements CredentialDriver {
  readonly storageType = "vault" as const;
  readonly readOnly: boolean;
  private dispatcherPromise: Promise<Dispatcher> | null = null;

  constructor(
    private readonly config: VaultCredentialStoreConfig,
    private readonly requestImplementation: VaultRequest = request,
    private readonly dispatcherFactory: VaultDispatcherFactory = (options) =>
      new Agent(options),
  ) {
    this.readOnly = config.readOnly;
  }

  async initialize(): Promise<void> {
    await this.dispatcher();
  }

  private dispatcher(): Promise<Dispatcher> {
    if (!this.dispatcherPromise) {
      this.dispatcherPromise = (async () => {
        const ca =
          this.config.address.protocol === "https:" && this.config.caCertPath
            ? await readFile(this.config.caCertPath)
            : undefined;
        return this.dispatcherFactory({
          connect: {
            ...(ca ? { ca } : {}),
            ...(this.config.tlsServerName
              ? { servername: this.config.tlsServerName }
              : {}),
            rejectUnauthorized: !this.config.skipVerify,
          },
          connectTimeout: VAULT_REQUEST_TIMEOUT_MS,
          headersTimeout: VAULT_REQUEST_TIMEOUT_MS,
          bodyTimeout: VAULT_REQUEST_TIMEOUT_MS,
          maxResponseSize: VAULT_MAX_RESPONSE_BYTES,
        });
      })().catch(() => {
        throw new CredentialStoreOperationError(
          "Vault TLS configuration could not be initialized",
          "VAULT_CONFIGURATION_INVALID",
        );
      });
    }
    return this.dispatcherPromise;
  }

  private endpoint(area: "data" | "metadata", credentialId: string): string {
    return `${this.prefixEndpoint(area)}/${encodePath(credentialId)}`;
  }

  private prefixEndpoint(area: "data" | "metadata"): string {
    const base = this.config.address.toString().replace(/\/+$/, "");
    return `${base}/v1/${encodePath(this.config.mount)}/${area}/${encodePath(
      this.config.pathPrefix,
    )}`;
  }

  private assertWritable(credentialId: string): void {
    if (!this.readOnly) return;
    throw new CredentialStoreOperationError(
      `This install uses a read-only Vault; ${credentialId} cannot be changed here. Update it from a read-write install or clear CREDENTIAL_VAULT_READ_ONLY.`,
      "CREDENTIAL_STORE_READ_ONLY",
    );
  }

  // A token without write capabilities fails the same way whether or not the install
  // declared itself read-only, so both produce the same actionable error.
  private deniedError(credentialId: string): CredentialStoreOperationError {
    return new CredentialStoreOperationError(
      `The Vault token is not permitted to modify ${credentialId}; this install has read-only access.`,
      "CREDENTIAL_STORE_READ_ONLY",
    );
  }

  private headers(hasBody: boolean): Record<string, string> {
    const headers: Record<string, string> = {
      ...this.config.headers,
      accept: "application/json",
      "x-vault-request": "true",
    };
    if (hasBody) headers["content-type"] = "application/json";
    if (this.config.token) headers["x-vault-token"] = this.config.token;
    if (this.config.namespace) {
      headers["x-vault-namespace"] = this.config.namespace;
    }
    return headers;
  }

  private async requestOnce(
    dispatcher: Dispatcher,
    url: string,
    init: VaultRequestOptions,
    timeoutMs: number,
  ): Promise<VaultResponse | { failure: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.requestImplementation(url, {
        method: init.method,
        headers: this.headers(Boolean(init.body)),
        body: init.body,
        dispatcher,
        signal: controller.signal,
        headersTimeout: timeoutMs,
        bodyTimeout: timeoutMs,
      });
      const { statusCode } = response;
      if (statusCode < 200 || statusCode >= 300) {
        // No operation needs Vault's error body. Cancel it immediately so a
        // stalled or broken stream cannot turn a 403 or 404 into a retry.
        controller.abort();
        return { statusCode, body: "" };
      }
      return { statusCode, body: await response.body.text() };
    } catch (error) {
      const failure = transportFailure(error, controller.signal);
      controller.abort();
      return { failure };
    } finally {
      clearTimeout(timer);
    }
  }

  private async call(
    operation: "list" | "write" | "delete",
    url: string,
    init: VaultRequestOptions,
  ): Promise<VaultResponse> {
    const result = await this.requestOnce(
      await this.dispatcher(),
      url,
      init,
      VAULT_REQUEST_TIMEOUT_MS,
    );
    if ("failure" in result) {
      throw new Error(
        `Vault credential ${operation} failed (${result.failure})`,
      );
    }
    return result;
  }

  private async read(
    credentialId: string,
    expectedKind?: CredentialKind,
    isCurrent?: () => boolean,
  ): Promise<VaultPayload | null> {
    const url = this.endpoint("data", credentialId);
    const start = performance.now();
    const deadline = start + VAULT_READ_BUDGET_MS;
    const dispatcher = await this.dispatcher().catch(() => null);
    let attempts = 0;
    let failure = dispatcher ? "TIMEOUT" : "CONFIGURATION";
    while (dispatcher && attempts < VAULT_MAX_READ_ATTEMPTS) {
      if (attempts > 0) {
        const delay = 100 + Math.floor(Math.random() * 151);
        if (performance.now() + delay >= deadline) break;
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
      // A write can begin and even roll back while the dispatcher or retry
      // timer is pending. Never send a new GET for a superseded read.
      if (isCurrent?.() === false) {
        failure = "credential changed";
        break;
      }
      // Recheck after the jitter: a busy event loop can wake up late.
      const timeout = Math.min(
        VAULT_REQUEST_TIMEOUT_MS,
        Math.floor(deadline - performance.now()),
      );
      if (timeout <= 0) break;
      attempts++;
      const result = await this.requestOnce(
        dispatcher,
        url,
        { method: "GET" },
        timeout,
      );
      // The original GET may finish with its pre-write value. A retry must
      // also stay in the original read group through response consumption.
      if (attempts > 1 && isCurrent?.() === false) {
        failure = "credential changed";
      } else if ("failure" in result) {
        failure = result.failure;
      } else if (result.statusCode === 404) {
        return null;
      } else if (result.statusCode < 200 || result.statusCode >= 300) {
        failure = `HTTP ${result.statusCode}`;
      } else {
        const payload = parseVaultPayload(result.body, credentialId);
        if (
          payload &&
          (expectedKind === undefined || payload.kind === expectedKind)
        ) {
          return payload;
        }
        failure = "invalid credential payload";
      }

      if (!RETRYABLE_READ_FAILURES.has(failure)) break;
    }

    const elapsed = Math.round(performance.now() - start);
    throw new Error(
      `Vault credential read failed (${failure}, ${attempts} attempt${attempts === 1 ? "" : "s"}, ${elapsed} ms)`,
    );
  }

  async get(
    descriptor: CredentialDescriptor,
    isCurrent?: () => boolean,
  ): Promise<Buffer | null> {
    const payload = await this.read(descriptor.id, descriptor.kind, isCurrent);
    return payload ? Buffer.from(payload.value, "base64") : null;
  }

  // Adoption only needs to know what a stored secret is, so the value is parsed for
  // validation and then dropped rather than returned to the caller.
  async describe(
    credentialId: string,
    isCurrent?: () => boolean,
  ): Promise<AdoptableCredential | null> {
    const payload = await this.read(credentialId, undefined, isCurrent);
    if (!payload) return null;
    return {
      id: credentialId,
      kind: payload.kind,
      ownerId: payload.ownerId,
    };
  }

  async list(): Promise<string[]> {
    const found: string[] = [];
    let visitedEntries = 0;
    const pending: Array<{ path: string; depth: number }> = [
      { path: "", depth: 0 },
    ];
    while (pending.length && visitedEntries < VAULT_MAX_LIST_ENTRIES) {
      const { path, depth } = pending.shift()!;
      for (const key of await this.listKeys(path)) {
        if (visitedEntries >= VAULT_MAX_LIST_ENTRIES) return found;
        visitedEntries += 1;
        const child = path
          ? `${path}/${key.replace(/\/$/, "")}`
          : key.replace(/\/$/, "");
        if (!key.endsWith("/")) {
          found.push(child);
          continue;
        }
        if (depth + 1 < VAULT_MAX_LIST_DEPTH) {
          pending.push({ path: child, depth: depth + 1 });
        }
      }
    }
    return found;
  }

  private async listKeys(path: string): Promise<string[]> {
    const base = this.prefixEndpoint("metadata");
    const url = `${path ? `${base}/${encodePath(path)}` : base}?list=true`;
    const response = await this.call("list", url, { method: "GET" });
    if (response.statusCode === 404) return [];
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw new Error(
        `Vault credential list failed (HTTP ${response.statusCode})`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(response.body);
    } catch {
      throw new Error("Vault returned an invalid credential listing");
    }
    const keys = (parsed as { data?: { keys?: unknown } } | null)?.data?.keys;
    if (!Array.isArray(keys)) {
      throw new Error("Vault returned an invalid credential listing");
    }
    return keys.filter(
      (key): key is string => typeof key === "string" && key.length > 0,
    );
  }

  async set(
    descriptor: CredentialDescriptor,
    value: Uint8Array,
  ): Promise<void> {
    this.assertWritable(descriptor.id);
    const response = await this.call(
      "write",
      this.endpoint("data", descriptor.id),
      {
        method: "POST",
        body: JSON.stringify({
          data: {
            value: Buffer.from(value).toString("base64"),
            version: 1,
            kind: descriptor.kind,
            ownerId: descriptor.ownerId ?? null,
          },
        }),
      },
    );
    if (response.statusCode === 403) throw this.deniedError(descriptor.id);
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw new Error(
        `Vault credential write failed (HTTP ${response.statusCode})`,
      );
    }
  }

  async delete(descriptor: CredentialDescriptor): Promise<void> {
    this.assertWritable(descriptor.id);
    const response = await this.call(
      "delete",
      this.endpoint("metadata", descriptor.id),
      { method: "DELETE" },
    );
    if (response.statusCode === 403) throw this.deniedError(descriptor.id);
    if (
      response.statusCode !== 404 &&
      (response.statusCode < 200 || response.statusCode >= 300)
    ) {
      throw new Error(
        `Vault credential delete failed (HTTP ${response.statusCode})`,
      );
    }
  }
}
