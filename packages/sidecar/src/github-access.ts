import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { GITHUB_ACCESS_PATH, GITHUB_ACCESS_REVISION_HEADER, type GitHubAccessChange, type GitHubAccessRow } from "@cairn/contract";
import type { GitHubTokenResult } from "@cairn/contract/fleet";
import {
  GITHUB_API_ORIGIN, GITHUB_TOKEN_EXPIRATION_HEADER, githubAccessChangeSchema, githubAccessVaultSchema,
  type CairnConfig, type GitHubAccessVaultRows,
} from "@cairn/contract/config";
import { ConfigPublicationError } from "@cairn/contract/config-writer";
import type { AccessAssertionVerifier } from "./access/index.ts";
import { readCredentialVault, type CredentialVault } from "./credential-vault.ts";
import { replySettings, serveSettingsRoute, type SettingsChangeContext } from "./settings-http.ts";

type Readiness = Pick<GitHubAccessRow, "expiresAt" | "status">;

/** `unreadable` is a vault that could not be read and `unchecked` a row whose access was never confirmed; neither is ready. */
export type OwnerAccess =
  | Readonly<{ kind: "ready"; token: string; generation: string }>
  | Readonly<{ kind: "no-access"; reason: "missing" | "denied" }>
  | Readonly<{ kind: "unchecked" }>
  | Readonly<{ kind: "unreadable" }>;

function expiry(headers: Headers): string | null {
  const value = headers.get(GITHUB_TOKEN_EXPIRATION_HEADER);
  const date = value === null ? NaN : Date.parse(value);
  return Number.isFinite(date) ? new Date(date).toISOString() : null;
}

function repositoryOwner(row: unknown): unknown {
  if (row === null || typeof row !== "object") return undefined;
  const owner = (row as { owner?: unknown }).owner;
  return owner !== null && typeof owner === "object" ? (owner as { login?: unknown }).login : undefined;
}

async function checkRead(owner: string, token: string, request: typeof fetch, client: AbortSignal): Promise<Readiness> {
  const signal = AbortSignal.any([client, AbortSignal.timeout(7000)]);
  let expiresAt: string | null = null;
  try {
    for (let page = 1; page <= 10; page++) {
      const url = new URL("/user/repos", GITHUB_API_ORIGIN);
      url.searchParams.set("per_page", "100");
      url.searchParams.set("page", String(page));
      const response = await request(url, {
        method: "GET", signal, redirect: "error",
        headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}` },
      });
      expiresAt = expiry(response.headers) ?? expiresAt;
      if (!response.ok) {
        await response.body?.cancel();
        const denied = response.status === 401;
        return { expiresAt, status: denied ? "denied" : "unknown" };
      }
      const rows: unknown = await response.json();
      if (!Array.isArray(rows)) return { expiresAt, status: "unknown" };
      if (rows.some(row => {
        const login = repositoryOwner(row);
        return typeof login === "string" && login.toLowerCase() === owner;
      })) return { expiresAt, status: "readable" };
      if (!response.headers.get("link")?.includes('rel="next"')) return { expiresAt, status: "denied" };
    }
  } catch {
    return { expiresAt, status: "unknown" };
  }
  return { expiresAt, status: "unknown" };
}

function publicRows(rows: GitHubAccessVaultRows): GitHubAccessRow[] {
  return rows.map(({ owner, expiresAt, status }) => ({ owner, expiresAt, status }));
}

const reply: (response: ServerResponse, code: number, body: { rows: GitHubAccessRow[] } | { error: string }) => void = replySettings;

const replyRefused = (response: ServerResponse) => reply(response, 403, { error: "Operator sign-in required" });

function revision(rows: GitHubAccessVaultRows): string {
  const digest = createHash("sha256").update(rows.map(row => row.generation).join(",")).digest("hex");
  return digest;
}

function replyRows(response: ServerResponse, rows: GitHubAccessVaultRows): void {
  response.setHeader(GITHUB_ACCESS_REVISION_HEADER, revision(rows));
  reply(response, 200, { rows: publicRows(rows) });
}

/** The vault's rows, an empty list when there is no vault entry, or the reader's fixed failure. */
async function vaultRows(vault: CredentialVault): Promise<GitHubAccessVaultRows | Readonly<{ failure: string }>> {
  const reading = await readCredentialVault(vault, githubAccessVaultSchema);
  return reading.kind === "rows" ? reading.rows : reading.kind === "missing" ? [] : { failure: reading.reason };
}

export async function readOwnerAccess(vault: CredentialVault, owner: string): Promise<OwnerAccess> {
  const rows = await vaultRows(vault);
  if ("failure" in rows) return { kind: "unreadable" };
  const row = rows.find(candidate => candidate.owner === owner);
  if (row === undefined) return { kind: "no-access", reason: "missing" };
  if (row.status === "denied") return { kind: "no-access", reason: "denied" };
  if (row.status === "unknown") return { kind: "unchecked" };
  return { kind: "ready", token: row.token, generation: row.generation };
}

/** Owners whose rows are ready, or none when the vault cannot be read; a failed read leaves the first failure standing. */
export async function readReadyOwners(vault: CredentialVault): Promise<readonly string[]> {
  const rows = await vaultRows(vault);
  return "failure" in rows ? [] : rows.filter(row => row.status !== "denied" && row.status !== "unknown").map(row => row.owner);
}

export class GitHubAccessRoutes {
  readonly #state = { saving: false };
  readonly #config: CairnConfig["sidecar"];
  readonly #vault: CredentialVault;
  readonly #fetchGitHub: typeof fetch;

  readonly #browserOrigin: string | undefined;

  constructor(config: CairnConfig["sidecar"], vault: CredentialVault, fetchGitHub: typeof fetch = fetch, browserOrigin?: string) {
    this.#browserOrigin = browserOrigin;
    this.#config = config;
    this.#vault = vault;
    this.#fetchGitHub = fetchGitHub;
  }

  async readToken(owner: string): Promise<GitHubTokenResult> {
    const row = (await this.#readRows()).find(candidate => candidate.owner === owner);
    return row === undefined ? { kind: "missing", browserOrigin: this.#browserOrigin } : { kind: "available", token: row.token };
  }

  /** One owner's token with the status and generation of the same vault row, so a caller can tell when the row changed. */
  readOwnerAccess(owner: string): Promise<OwnerAccess> {
    return readOwnerAccess(this.#vault, owner);
  }

  handleHttp(request: IncomingMessage, response: ServerResponse, verifier: AccessAssertionVerifier | undefined): boolean {
    if (request.url !== GITHUB_ACCESS_PATH) return false;
    serveSettingsRoute(request, response, verifier, {
      label: "GitHub", config: this.#config, vault: this.#vault, state: this.#state,
      invalidChange: "Enter a GitHub owner and fine-grained token",
      parse: (body) => {
        const change = githubAccessChangeSchema.safeParse(body);
        return change.success ? change.data : undefined;
      },
      list: async (reply, live) => {
        const rows = await this.#readRows();
        return live() ? replyRows(reply, rows) : replyRefused(reply);
      },
      change: (change, context) => this.#change(change, context),
    });
    return true;
  }

  /** A vault that cannot be read throws its fixed string, which the route shell answers with its 503. */
  async #readRows(): Promise<GitHubAccessVaultRows> {
    const rows = await vaultRows(this.#vault);
    if ("failure" in rows) throw new Error(rows.failure);
    return rows;
  }

  async #change(change: GitHubAccessChange, { request, response, live, signal }: SettingsChangeContext): Promise<void> {
    const revisionHeader = request.headers[GITHUB_ACCESS_REVISION_HEADER];
    const expected = typeof revisionHeader === "string" ? revisionHeader : undefined;
    signal.throwIfAborted();
    if (!live()) return replyRefused(response);
    const rows = await this.#readRows();
    if (expected !== revision(rows)) return reply(response, 409, { error: "Reload GitHub access" });
    const prior = rows.find(row => row.owner === change.owner);
    if (change.operation === "add" && prior !== undefined) return reply(response, 409, { error: "GitHub owner already exists" });
    if (change.operation !== "add" && prior === undefined) {
      return reply(response, 409, { error: "Reload GitHub access" });
    }
    if (change.operation === "add" && rows.length === 200) return reply(response, 409, { error: "GitHub owner limit reached" });

    const next = rows.filter(row => row.owner !== change.owner);
    if (change.operation !== "remove") {
      const reading = await checkRead(change.owner, change.token, this.#fetchGitHub, signal);
      next.push({ owner: change.owner, generation: randomUUID(), token: change.token, ...reading });
    }
    if (!live()) return replyRefused(response);
    signal.throwIfAborted();
    next.sort((first, second) => first.owner.localeCompare(second.owner));
    try {
      await this.#vault.write(JSON.stringify(next));
    } catch (error) {
      if (!(error instanceof ConfigPublicationError)) throw error;
      return reply(response, 503, { error: error.outcome === "confirmed-refused" ? "GitHub access not saved" : "GitHub access save unconfirmed" });
    }
    replyRows(response, next);
  }
}
