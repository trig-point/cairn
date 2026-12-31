import { createPrivateKey, randomBytes, randomInt } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isDeepStrictEqual } from "node:util";
import {
  CHANGE_GITHUB_APP, GITHUB_APP_STATUS_PATH, GITHUB_APPS_MAX, GITHUB_APPS_PATH, GITHUB_WORKFLOW_PUSH_CALLBACK_PATH, githubAccountSchema, githubAppChangeSchema, githubAppConversionSchema, githubAppDetailSchema,
  githubWorkflowAppConversionSchema, githubWorkflowAppVaultSchema,
  CAIRN_SOURCE_REPOSITORY, GITHUB_WEB_ORIGIN, githubAppVaultSchema, githubInstallationsSchema, githubInstallationRepositoriesSchema,
  githubRepositoryInstallationSchema, githubRepositoryTokenSchema, normalizeRepositoryKey,
  type GitHubApp, type GitHubAppChange, type GitHubAppStatus, type GitHubAppVaultRow, type GitHubWorkflowAppVaultRow,
} from "@cairn/contract";
import { GITHUB_API_ORIGIN, type CairnConfig } from "@cairn/contract/config";
import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { ConfigPublicationError } from "@cairn/contract/config-writer";
import { SignJWT } from "jose";
import type { AccessAssertionVerifier } from "./access/index.ts";
import { mayHoldEntry, readCredentialVault, type CredentialVault, type VaultRowsSchema } from "./credential-vault.ts";
import { checkPersonRequest, personCheckCompleted, personWriteRefusal } from "./person-check-http.ts";
import { replySettings, serveSettingsRoute, type SettingsChangeContext } from "./settings-http.ts";

const GITHUB_APP_REQUEST_LIMIT_MS = 7000;
/** How long GitHub accepts the code, so also how long a started app is remembered. */
export const GITHUB_APP_MARK_LIFETIME_MS = 60 * 60 * 1000;
export const GITHUB_APP_EXCHANGE_ATTEMPTS = 3;
const SAVE_ATTEMPTS = 3;
const NAME_MAX = 34;
const PROJECT_PAGE = `${GITHUB_WEB_ORIGIN}/${CAIRN_SOURCE_REPOSITORY}`;
/** The owner approves any later addition on GitHub, so every right is asked for now. */
const APP_PERMISSIONS = {
  checks: "write", statuses: "write", metadata: "read", pull_requests: "read", contents: "read", actions: "read",
} as const;
/** Sends workflow changes. The host keeps no private key of it, so it can act only while the operator authorizes it. */
const WORKFLOW_PUSH_PERMISSIONS = { contents: "write", workflows: "write", metadata: "read" } as const;
const INSTALLATION_PAGES = 10;

export type GitHubAppDependencies = Readonly<{
  fetch: typeof fetch;
  now: () => number;
  deadline: (milliseconds: number) => AbortSignal;
  diagnostics: (message: string) => void;
}>;

const nativeDependencies: GitHubAppDependencies = {
  fetch: (input, init) => fetch(input, init),
  now: Date.now,
  deadline: (milliseconds) => AbortSignal.timeout(milliseconds),
  diagnostics: (message) => process.stderr.write(`${message}\n`),
};

type Kind = GitHubApp["kind"];
type Row = GitHubAppVaultRow | GitHubWorkflowAppVaultRow;
type Store = Readonly<{ vault: CredentialVault; probe: CredentialVault }>;
export type GitHubAppStores = Readonly<Record<Kind, Store>>;
/** The rows of every vault that could be read, and the kinds of those that could not. */
type SavedApps = Readonly<{ rows: readonly Row[]; unreadable: readonly Kind[] }>;

const VAULT_SCHEMAS: Readonly<Record<Kind, VaultRowsSchema<Row[]>>> = { checks: githubAppVaultSchema, "workflow-push": githubWorkflowAppVaultSchema };

type Pending = {
  kind: Kind;
  owner: string;
  accountId: number;
  origin: string;
  expiresAt: number;
  attempts: number;
  /** Set once GitHub has handed over the app, so a failed save needs no second exchange. */
  row?: Row;
};

type Reply = Readonly<{ code: number; body: object }>;
const refusal = (code: number, error: string): Reply => ({ code, body: { error } });
const SIGN_IN = refusal(403, "Operator sign-in required");
const START_AGAIN = refusal(409, "Start the GitHub app again");
const ALREADY_SAVED = refusal(409, "An app for this account is already saved");

const publicApp = ({ kind, appId, name, owner }: Row): GitHubApp => ({ kind, appId, name, owner });
const listed = ({ rows, unreadable }: SavedApps) => ({ apps: rows.map(publicApp), ...(unreadable.length === 0 ? {} : { unreadable }) });

function appName(prefix: string, owner: string): string {
  const suffix = randomInt(36 ** 4).toString(36).padStart(4, "0");
  const fixed = `${prefix}  ${suffix}`;
  return `${prefix} ${owner.slice(0, NAME_MAX - fixed.length).replace(/-+$/u, "")} ${suffix}`;
}

function manifest(kind: Kind, owner: string, origin: string): object {
  const rights = kind === "checks"
    ? { name: appName(PRODUCT_NAME, owner), default_permissions: APP_PERMISSIONS }
    : {
      name: appName(`${PRODUCT_NAME} push`, owner), default_permissions: WORKFLOW_PUSH_PERMISSIONS,
      callback_urls: [`${origin}${GITHUB_WORKFLOW_PUSH_CALLBACK_PATH}`],
    };
  return {
    ...rights, url: PROJECT_PAGE, public: false, redirect_url: `${origin}/settings`, default_events: [],
    // GitHub calls a webhook active unless told otherwise, and refuses one without a url.
    hook_attributes: { url: PROJECT_PAGE, active: false },
  };
}

/** The row to keep, built only from the fields this kind's schema reads; undefined for an unreadable answer. */
function convertedRow(pending: Pending, converted: unknown): Readonly<{ accountId: number; row: Row }> | undefined {
  const saved = { owner: pending.owner, accountId: pending.accountId };
  if (pending.kind === "checks") {
    const app = githubAppConversionSchema.safeParse(converted);
    if (!app.success) return undefined;
    const { id, name, client_id, pem, owner } = app.data;
    return { accountId: owner.id, row: { kind: "checks", appId: id, name, ...saved, clientId: client_id, privateKey: pem } };
  }
  const app = githubWorkflowAppConversionSchema.safeParse(converted);
  if (!app.success) return undefined;
  const { id, name, client_id, client_secret, html_url, owner } = app.data;
  return { accountId: owner.id, row: { kind: "workflow-push", appId: id, name, ...saved, clientId: client_id, clientSecret: client_secret, pageUrl: html_url } };
}

function githubHeaders(authorization?: string): Record<string, string> {
  return {
    accept: "application/vnd.github+json", "user-agent": "cairn",
    ...(authorization === undefined ? {} : { authorization: `Bearer ${authorization}` }),
  };
}

async function appSignature(row: GitHubAppVaultRow, now: number): Promise<string> {
  const seconds = Math.floor(now / 1000);
  return new SignJWT({}).setProtectedHeader({ alg: "RS256" }).setIssuer(row.clientId)
    .setIssuedAt(seconds - 60).setExpirationTime(seconds + 540).sign(createPrivateKey(row.privateKey));
}

/** The vault's rows, an empty list when there is no entry. A vault that cannot be read throws its fixed string. */
async function savedRows<Saved>(vault: CredentialVault, schema: VaultRowsSchema<Saved[]>): Promise<Saved[]> {
  const reading = await readCredentialVault(vault, schema);
  if (reading.kind === "rows") return reading.rows;
  if (reading.kind !== "missing") throw new Error(reading.reason);
  if (await mayHoldEntry(vault)) throw new Error(`${vault.label} credential store unreadable`);
  return [];
}

export async function storedCheckAppId(vault: CredentialVault | undefined, owner: string): Promise<number | null> {
  if (vault === undefined) throw new Error("GitHub App credential store is unavailable");
  const rows = await savedRows(vault, githubAppVaultSchema);
  const matching = rows.filter((row) => row.owner.toLowerCase() === owner.toLowerCase());
  if (matching.length > 1) throw new Error("More than one GitHub check app is configured for this owner");
  return matching[0]?.appId ?? null;
}

export async function installedCheckRepositories(vault: CredentialVault, shutdown: AbortSignal, dependencies = nativeDependencies) {
  const rows = await savedRows(vault, githubAppVaultSchema);
  const deadline = () => AbortSignal.any([shutdown, dependencies.deadline(GITHUB_APP_REQUEST_LIMIT_MS)]);
  const repositories = new Map<string, number>();
  let incomplete = false;
  const collect = async (jobs: Promise<void>[]) => {
    for (const result of await Promise.allSettled(jobs)) {
      if (result.status === "fulfilled") continue;
      incomplete = true;
      if (!shutdown.aborted) dependencies.diagnostics(`GitHub installation coverage could not be read: ${result.reason instanceof Error ? result.reason.name : "unknown"}`);
    }
  };
  await collect(rows.map(async (row) => {
    const signal = deadline();
    const headers = githubHeaders(await appSignature(row, dependencies.now()));
    const installations = githubInstallationsSchema.element.extend(githubRepositoryInstallationSchema.shape).array();
    const list = await installedPages(dependencies, "/app/installations", headers, signal, async (response) => installations.parse(await response.json()));
    await collect(list.filter(({ suspended_at }) => suspended_at === null).map(async ({ id }) => {
      const signal = deadline();
      const reply = await dependencies.fetch(new URL(`/app/installations/${id}/access_tokens`, GITHUB_API_ORIGIN), {
        method: "POST", headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ permissions: { metadata: "read" } }), signal, redirect: "error",
      });
      if (!reply.ok) throw new Error(`GitHub installation token request returned ${reply.status}`);
      const { token } = githubRepositoryTokenSchema.pick({ token: true }).parse(await reply.json());
      const repos = await installedPages(dependencies, "/installation/repositories", githubHeaders(token), signal,
        async (response) => githubInstallationRepositoriesSchema.parse(await response.json()).repositories);
      for (const { full_name } of repos) {
        const name = normalizeRepositoryKey(full_name);
        if (name !== undefined) repositories.set(name, row.appId);
      }
    }));
  }));
  return { repositories, incomplete };
}

async function installedPages<Item>(dependencies: GitHubAppDependencies, path: string, headers: Record<string, string>,
  signal: AbortSignal, parse: (response: Response) => Promise<Item[]>): Promise<Item[]> {
  const items: Item[] = [];
  for (let page = 1; page <= INSTALLATION_PAGES; page++) {
    const reply = await dependencies.fetch(new URL(`${path}?per_page=100&page=${page}`, GITHUB_API_ORIGIN), { headers, signal, redirect: "error" });
    if (!reply.ok) throw new Error(`GitHub installation listing returned ${reply.status}`);
    items.push(...await parse(reply));
    if (!reply.headers.get("link")?.includes('rel="next"')) return items;
  }
  throw new Error("GitHub installation listing was incomplete");
}

export type RepositoryToken =
  | Readonly<{ kind: "token"; token: string; expiresAt: string }>
  | Readonly<{ kind: "no-app" | "not-installed" | "unverified" }>;

/** A short-lived key for one repository with exactly these rights, from the checks app's vault. Nothing is kept. */
export async function createRepositoryToken(
  vault: CredentialVault, repository: string, permissions: Readonly<Record<string, "read" | "write">>,
  dependencies: GitHubAppDependencies = nativeDependencies,
): Promise<RepositoryToken> {
  const [owner = "", name = "", extra] = repository.split("/");
  if (name === "" || extra !== undefined) return { kind: "no-app" };
  const signal = dependencies.deadline(GITHUB_APP_REQUEST_LIMIT_MS);
  try {
    const rows = await savedRows<GitHubAppVaultRow>(vault, githubAppVaultSchema);
    // GitHub frees a login after a rename, so the newest app saved under it is the right one.
    let row = rows.findLast(candidate => candidate.owner === owner.toLowerCase());
    if (row === undefined) {
      // A renamed account keeps its number.
      const lookup = await dependencies.fetch(new URL(`/users/${encodeURIComponent(owner)}`, GITHUB_API_ORIGIN), { headers: githubHeaders(), signal, redirect: "error" });
      if (lookup.status === 404) return { kind: "no-app" };
      if (!lookup.ok) return { kind: "unverified" };
      const account = githubAccountSchema.parse(await lookup.json());
      row = rows.find(candidate => candidate.accountId === account.id);
      if (row === undefined) return { kind: "no-app" };
    }
    const headers = githubHeaders(await appSignature(row, dependencies.now()));
    const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/installation`;
    const found = await dependencies.fetch(new URL(path, GITHUB_API_ORIGIN), { headers, signal, redirect: "error" });
    if (found.status === 404) return { kind: "not-installed" };
    if (!found.ok) return { kind: "unverified" };
    const { id } = githubRepositoryInstallationSchema.parse(await found.json());
    const created = await dependencies.fetch(new URL(`/app/installations/${id}/access_tokens`, GITHUB_API_ORIGIN), {
      method: "POST", headers: { ...headers, "content-type": "application/json" }, signal, redirect: "error", body: JSON.stringify({ repositories: [name], permissions }),
    });
    if (!created.ok) return { kind: "unverified" };
    const { token, expires_at, repositories, permissions: granted } = githubRepositoryTokenSchema.parse(await created.json());
    // The list says what the key reaches.
    if (repositories.length !== 1 || repositories[0]!.name.toLowerCase() !== name.toLowerCase()) return { kind: "unverified" };
    // GitHub may add metadata: read by itself.
    if (!isDeepStrictEqual({ metadata: "read", ...granted }, { metadata: "read", ...permissions })) return { kind: "unverified" };
    return { kind: "token", token, expiresAt: expires_at };
  } catch (error) {
    // The name only: a fetch or parse message can quote what it was given.
    dependencies.diagnostics(`GitHub app repository key failed: ${error instanceof Error ? error.name : "unknown"}`);
    return { kind: "unverified" };
  }
}

export class GitHubAppRoutes {
  readonly #state = { saving: false };
  readonly #pending = new Map<string, Pending>();
  readonly #config: CairnConfig["sidecar"];
  readonly #stores: GitHubAppStores;
  readonly #dependencies: GitHubAppDependencies;

  constructor(config: CairnConfig["sidecar"], stores: GitHubAppStores, dependencies: Partial<GitHubAppDependencies> = {}) {
    this.#config = config;
    this.#stores = stores;
    this.#dependencies = { ...nativeDependencies, ...dependencies };
  }

  handleHttp(request: IncomingMessage, response: ServerResponse, verifier: AccessAssertionVerifier | undefined): boolean {
    const statuses = request.url === GITHUB_APP_STATUS_PATH;
    if (!statuses && request.url !== GITHUB_APPS_PATH) return false;
    serveSettingsRoute<GitHubAppChange>(request, response, verifier, {
      // One write lock for both vaults' changes.
      label: "GitHub app", config: this.#config, vault: this.#stores.checks.vault, state: this.#state,
      invalidChange: "Invalid GitHub app request",
      parse: (body) => {
        const change = githubAppChangeSchema.safeParse(body);
        return statuses || !change.success ? undefined : change.data;
      },
      list: async (reply, live) => {
        const saved = await this.#saved();
        const body = statuses ? { statuses: await this.#statuses(saved.rows) } : listed(saved);
        return live() ? replySettings(reply, 200, body) : replySettings(reply, SIGN_IN.code, SIGN_IN.body);
      },
      change: async (change, context) => {
        let result: Reply | undefined;
        if (change.operation === "finish") result = await this.#change(change, context);
        else {
          const checked = await checkPersonRequest(request, verifier, CHANGE_GITHUB_APP, change, async live => {
            result = await this.#change(change, { ...context, live: () => context.live() && live() });
          }, this.#config.allowedOrigins);
          if (!personCheckCompleted(checked) || result === undefined) return replySettings(response, 403, personWriteRefusal);
        }
        const { code, body } = result;
        replySettings(context.response, code, body);
      },
    });
    return true;
  }

  async #change(change: GitHubAppChange, context: SettingsChangeContext): Promise<Reply> {
    context.signal.throwIfAborted();
    if (!context.live()) return SIGN_IN;
    if (change.operation === "begin") return this.#begin(change, context);
    if (change.operation === "finish") return this.#finish(change.state, change.code, context.request.headers.origin ?? "", context.live);
    return this.#remove(change.appId, context.live);
  }

  #rows(kind: Kind): Promise<Row[]> {
    return savedRows(this.#stores[kind].vault, VAULT_SCHEMAS[kind]);
  }

  /** One unreadable vault does not hide the other's apps; with neither readable, this throws. */
  async #saved(): Promise<SavedApps> {
    const kinds = ["checks", "workflow-push"] as const;
    const readings = await Promise.allSettled(kinds.map(kind => this.#rows(kind)));
    if (readings.every(reading => reading.status === "rejected")) throw readings[0]!.reason;
    const unreadable = kinds.filter((kind, index) => {
      const reading = readings[index]!;
      if (reading.status === "fulfilled") return false;
      // savedRows throws only fixed strings.
      this.#dependencies.diagnostics(`GitHub app vault unreadable: ${kind}: ${(reading.reason as Error).message}`);
      return true;
    });
    const rows = readings.flatMap(reading => reading.status === "fulfilled" ? reading.value : []);
    return { rows: rows.sort((first, second) => first.owner.localeCompare(second.owner)), unreadable };
  }

  async #remove(appId: number, live: () => boolean): Promise<Reply> {
    const saved = await this.#saved();
    const found = saved.rows.find(row => row.appId === appId);
    if (found === undefined) {
      return saved.unreadable.length === 0 ? refusal(409, "Reload GitHub apps") : refusal(503, "GitHub app credential store unavailable");
    }
    const next = (await this.#rows(found.kind)).filter(row => row.appId !== appId);
    const savedOutcome = await this.#save(found.kind, next, live);
    if (savedOutcome === "signed-out") return SIGN_IN;
    if (savedOutcome === "failed") return refusal(503, "GitHub app not removed");
    return { code: 200, body: listed({ rows: saved.rows.filter(row => row !== found), unreadable: saved.unreadable }) };
  }

  async #begin({ kind, owner }: Extract<GitHubAppChange, { operation: "begin" }>, { request, live, signal }: SettingsChangeContext): Promise<Reply> {
    const rows = await this.#rows(kind);
    const unanswered = refusal(503, "GitHub did not answer. Try again");
    let account;
    try {
      const lookup = await this.#dependencies.fetch(new URL(`/users/${owner}`, GITHUB_API_ORIGIN), {
        headers: githubHeaders(), redirect: "error",
        signal: AbortSignal.any([signal, this.#dependencies.deadline(GITHUB_APP_REQUEST_LIMIT_MS)]),
      });
      if (lookup.status === 404) return refusal(409, "No GitHub account has this name");
      if (!lookup.ok) return unanswered;
      account = githubAccountSchema.parse(await lookup.json());
    } catch (error) {
      this.#dependencies.diagnostics(`GitHub app account lookup failed: ${error instanceof Error ? error.name : "unknown"}`);
      return unanswered;
    }
    if (rows.some(row => row.accountId === account.id)) return ALREADY_SAVED;
    if (rows.length >= GITHUB_APPS_MAX) return refusal(409, "GitHub app limit reached");
    if (!await this.#storeTakes(kind, rows)) return refusal(503, "This computer could not store a GitHub app key");
    signal.throwIfAborted();
    if (!live()) return SIGN_IN;

    const origin = request.headers.origin ?? "";
    const now = this.#dependencies.now();
    for (const [mark, pending] of this.#pending) if (pending.expiresAt <= now) this.#pending.delete(mark);
    const state = randomBytes(24).toString("base64url");
    this.#pending.set(state, { kind, owner, accountId: account.id, origin, expiresAt: now + GITHUB_APP_MARK_LIFETIME_MS, attempts: 0 });
    const page = account.type === "Organization" ? `/organizations/${owner}/settings/apps/new` : "/settings/apps/new";
    const action = new URL(page, GITHUB_WEB_ORIGIN);
    action.searchParams.set("state", state);
    return {
      code: 200,
      body: {
        action: action.href,
        manifest: manifest(kind, owner, origin),
      },
    };
  }

  /** Stores, reads back and erases a value as long as the saved rows plus one, under the probe's own name. */
  async #storeTakes(kind: Kind, rows: readonly Row[]): Promise<boolean> {
    const oneMore = rows.length === 0 ? 2400 : Math.ceil(JSON.stringify(rows).length / rows.length);
    const value = "x".repeat(JSON.stringify(rows).length + oneMore);
    const { probe } = this.#stores[kind];
    try {
      return await this.#inVault(kind, async () => {
        try {
          await probe.write(value);
          return await probe.read() === value;
        } finally {
          await probe.write("[]");
        }
      });
    } catch (error) {
      this.#dependencies.diagnostics(`GitHub app store check failed: ${error instanceof Error ? error.name : "unknown"}`);
      return false;
    }
  }

  async #finish(state: string, code: string, origin: string, live: () => boolean): Promise<Reply> {
    const pending = this.#pending.get(state);
    if (pending === undefined || pending.origin !== origin || pending.expiresAt <= this.#dependencies.now()) return START_AGAIN;
    // Read first: an unreadable vault must not use up GitHub's code.
    const rows = await this.#rows(pending.kind);
    if (pending.row === undefined) {
      const failed = await this.#exchange(state, pending, code);
      if (failed !== undefined) return failed;
    }
    const row = pending.row!;
    if (rows.some(saved => saved.accountId === row.accountId)) {
      this.#pending.delete(state);
      return ALREADY_SAVED;
    }
    const markLive = () => this.#pending.get(state) === pending && pending.expiresAt > this.#dependencies.now();
    const next = [...rows, row].sort((first, second) => first.owner.localeCompare(second.owner));
    for (let attempt = 1; attempt <= SAVE_ATTEMPTS; attempt++) {
      const outcome = await this.#save(row.kind, next, () => live() && markLive());
      if (outcome === "signed-out") return markLive() ? SIGN_IN : START_AGAIN;
      if (outcome === "saved") {
        this.#pending.delete(state);
        return { code: 200, body: { app: publicApp(row) } };
      }
    }
    return refusal(503, "GitHub app not saved. Try again");
  }

  /** Keeps the row on `pending`, or returns why not. Neither the browser nor the sign-in can stop it. */
  async #exchange(state: string, pending: Pending, code: string): Promise<Reply | undefined> {
    pending.attempts++;
    const usedUp = () => { this.#pending.delete(state); };
    const retry = () => {
      if (pending.attempts < GITHUB_APP_EXCHANGE_ATTEMPTS) return refusal(503, "GitHub did not answer. Try again");
      usedUp();
      return refusal(503, "GitHub did not answer. Start again");
    };
    let converted: unknown;
    try {
      const response = await this.#dependencies.fetch(new URL(`/app-manifests/${code}/conversions`, GITHUB_API_ORIGIN), {
        method: "POST", headers: githubHeaders(), redirect: "error",
        signal: this.#dependencies.deadline(GITHUB_APP_REQUEST_LIMIT_MS),
      });
      // 403 and 429 can be GitHub's request limit, which leaves the code good.
      if (response.status === 403 || response.status === 429) return retry();
      if (response.status >= 400 && response.status < 500) {
        usedUp();
        return refusal(409, "GitHub refused the code. Start again");
      }
      if (!response.ok) return retry();
      converted = await response.json();
    } catch (error) {
      this.#dependencies.diagnostics(`GitHub app exchange failed: ${error instanceof Error ? error.name : "unknown"}`);
      return retry();
    }
    const app = convertedRow(pending, converted);
    if (app === undefined) {
      this.#dependencies.diagnostics(`GitHub app answer unreadable: ${pending.kind}`);
      usedUp();
      return refusal(503, "GitHub's answer could not be read. Start again");
    }
    if (app.accountId !== pending.accountId) {
      usedUp();
      return refusal(409, "GitHub made this app for another account");
    }
    pending.row = app.row;
    return undefined;
  }

  /** Taking a vault's own lock also makes its folder, which the write needs and uninstall looks for. */
  async #inVault<Result>(kind: Kind, use: () => Promise<Result>): Promise<Result> {
    // The route already holds the checks vault's lock.
    if (kind === "checks") return use();
    const lock = await this.#stores[kind].vault.takeWriteLock();
    if (lock === undefined) throw new Error("GitHub app vault busy");
    try {
      return await use();
    } finally {
      lock.release();
    }
  }

  async #save(kind: Kind, rows: readonly Row[], live: () => boolean): Promise<"saved" | "signed-out" | "failed"> {
    const expired = new Error("Operator sign-in required");
    try {
      return await this.#inVault(kind, async () => {
        if (!live()) return "signed-out";
        await this.#stores[kind].vault.write(JSON.stringify(rows), () => { if (!live()) throw expired; });
        return "saved";
      });
    } catch (error) {
      if (error === expired || (error instanceof ConfigPublicationError && error.cause === expired)) return "signed-out";
      const outcome = error instanceof ConfigPublicationError ? error.outcome : error instanceof Error ? error.name : "unknown";
      this.#dependencies.diagnostics(`GitHub app save failed: ${outcome}`);
      return "failed";
    }
  }

  #statuses(rows: readonly Row[]): Promise<GitHubAppStatus[]> {
    return Promise.all(rows.map(async row => {
      // With no private key, the workflow app's page is the one GitHub named when it made the app.
      const [status, url] = await Promise.all([this.#status(row), row.kind === "checks" ? this.#page(row) : row.pageUrl]);
      return { appId: row.appId, status, ...(url === undefined ? {} : { url }) };
    }));
  }

  /** GitHub's own address for the app, since its name can be changed on GitHub's form. */
  async #page(row: GitHubAppVaultRow): Promise<string | undefined> {
    try {
      const response = await this.#dependencies.fetch(new URL("/app", GITHUB_API_ORIGIN), {
        headers: githubHeaders(await appSignature(row, this.#dependencies.now())),
        signal: this.#dependencies.deadline(GITHUB_APP_REQUEST_LIMIT_MS), redirect: "error",
      });
      if (response.ok) return githubAppDetailSchema.parse(await response.json()).html_url;
    } catch (error) {
      this.#dependencies.diagnostics(`GitHub app page lookup failed: ${error instanceof Error ? error.name : "unknown"}`);
    }
    return undefined;
  }

  /** "not-installed" only once every page of GitHub's list was read and none is the account's. */
  async #status(row: Row): Promise<GitHubAppStatus["status"]> {
    // With no private key there is nothing to ask GitHub with.
    if (row.kind !== "checks") return "unverified";
    const signal = this.#dependencies.deadline(GITHUB_APP_REQUEST_LIMIT_MS);
    try {
      const headers = githubHeaders(await appSignature(row, this.#dependencies.now()));
      for (let page = 1; page <= INSTALLATION_PAGES; page++) {
        const url = new URL("/app/installations", GITHUB_API_ORIGIN);
        url.searchParams.set("per_page", "100");
        url.searchParams.set("page", String(page));
        const response = await this.#dependencies.fetch(url, { headers, signal, redirect: "error" });
        if (!response.ok) return "unverified";
        const installations = githubInstallationsSchema.parse(await response.json());
        const own = installations.find(installation => installation.account?.id === row.accountId);
        if (own !== undefined) return own.suspended_at === null ? own.repository_selection : "suspended";
        if (!response.headers.get("link")?.includes('rel="next"')) return "not-installed";
      }
    } catch (error) {
      this.#dependencies.diagnostics(`GitHub app status failed: ${error instanceof Error ? error.name : "unknown"}`);
    }
    return "unverified";
  }
}
