import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  isLinearKey, LINEAR_CONNECTIONS_PATH, LINEAR_VAULT_MAX_ROWS, linearConnectionChangeSchema, linearVaultRowsSchema,
  type LinearConnectionChange, type LinearConnectionsResponse, type LinearVaultRows,
} from "@cairn/contract";
import type { CairnConfig } from "@cairn/contract/config";
import { ConfigPublicationError } from "@cairn/contract/config-writer";
import type { AccessAssertionVerifier } from "./access/index.ts";
import { readCredentialVault, type CredentialVault } from "./credential-vault.ts";
import { replySettings, serveSettingsRoute, type SettingsChangeContext } from "./settings-http.ts";
import { LinearDriver, type Transport } from "./tracked-work-linear.ts";
import type { LinearQuota } from "./tracked-work-linear-quota.ts";
type Body = LinearConnectionsResponse | Readonly<{ error: string }>;
type Configured = LinearConnectionsControl["configured"];

/** What Settings uses to change Linear connections. Each change runs alone, under the route's save flag and the vault's write lock. */
export type LinearConnectionsControl = Readonly<{
  configured: NonNullable<CairnConfig["sidecar"]["linear"]>["connections"];
  /** The workspaces in the confirmed project URLs of items stored under this connection name. */
  storedWorkspaces(name: string): ReadonlySet<string>;
  /** True until the Settings vault has been read; changes are refused until then. */
  loading(): boolean;
  /**
   * Moves the reads from `prior` to `next` around `write`. A removed connection stops and its reads end before the
   * write; a failed write restores `prior`. Once the write commits, the rest runs regardless of what the client does.
   */
  change(prior: LinearVaultRows, next: LinearVaultRows, write: () => Promise<void>): Promise<void>;
}>;

/** The only response path for this route: a body that carries any key in hand, raw, base64 or URL-encoded, leaves as an empty 500. */
function reply(response: ServerResponse, code: number, body: Body, keys: readonly string[]): void {
  const forms = keys.filter(isLinearKey).flatMap((key) => [key, Buffer.from(key).toString("base64"), encodeURIComponent(key)]);
  replySettings(response, code, body, (serialized) => forms.some((form) => serialized.includes(form)));
}

function listing(configured: Configured, rows: LinearVaultRows, writable: boolean): LinearConnectionsResponse {
  return {
    writable,
    rows: [
      ...Object.entries(configured).map(([name, { workspace }]) => ({ name, workspace: workspace ?? null, source: "config" as const, checkedAt: null })),
      ...rows.map(({ name, workspace, checkedAt }) => ({ name, workspace, source: "settings" as const, checkedAt })),
    ],
  };
}

/** Why an add or a key replacement cannot go ahead before Linear is asked, or undefined when it can. */
function refusal(change: LinearConnectionChange, configured: Configured, rows: LinearVaultRows): Readonly<{ code: number; error: string }> | undefined {
  const stored = rows.find((row) => row.name === change.name);
  const inConfig = Object.hasOwn(configured, change.name);
  if (change.operation !== "add") {
    if (inConfig && (change.operation === "replace" || stored === undefined)) return { code: 409, error: "This connection is set in the host config" };
    return stored === undefined ? { code: 409, error: "Reload Linear connections" } : undefined;
  }
  if (inConfig || stored !== undefined) return { code: 409, error: "Linear connection name already exists" };
  if (rows.some((row) => row.workspace === change.workspace) || Object.values(configured).some((connection) => connection.workspace === change.workspace)) {
    return { code: 409, error: "Linear workspace already connected" };
  }
  const bare = Object.keys(configured).find((name) => configured[name]?.workspace === undefined);
  if (bare !== undefined) return { code: 409, error: `Set sidecar.linear.connections.${bare}.workspace first` };
  return rows.length >= LINEAR_VAULT_MAX_ROWS ? { code: 409, error: "Linear connection limit reached" } : undefined;
}

/** `/settings/linear-connections`: lists config and Settings connections, and adds, replaces and removes Settings connections. */
export class LinearConnectionRoutes {
  readonly #state = { saving: false };
  readonly #config: CairnConfig["sidecar"];
  readonly #vault: CredentialVault | undefined;
  readonly #control: LinearConnectionsControl | undefined;
  readonly #transport: Transport;
  readonly #now: () => Date;

  constructor(options: Readonly<{ config: CairnConfig["sidecar"]; vault: CredentialVault | undefined; control: LinearConnectionsControl | undefined; quota: LinearQuota; fetchRequest?: typeof fetch; now?: () => Date }>) {
    this.#config = options.config;
    this.#vault = options.control === undefined ? undefined : options.vault;
    this.#control = options.control;
    this.#transport = { fetch: options.fetchRequest ?? fetch, quota: options.quota };
    this.#now = options.now ?? (() => new Date());
  }

  handleHttp(request: IncomingMessage, response: ServerResponse, verifier: AccessAssertionVerifier | undefined): boolean {
    if (request.url !== LINEAR_CONNECTIONS_PATH) return false;
    serveSettingsRoute(request, response, verifier, {
      label: "Linear", config: this.#config, vault: this.#vault, state: this.#state,
      invalidChange: "Enter a Linear connection name, workspace and key",
      parse: (body) => {
        const change = linearConnectionChangeSchema.safeParse(body);
        return change.success ? change.data : undefined;
      },
      list: async (answer, live) => {
        const rows = await this.#readRows();
        if (!live()) return reply(answer, 403, { error: "Operator sign-in required" }, []);
        if ("failure" in rows) return reply(answer, 503, { error: rows.failure }, []);
        reply(answer, 200, listing(this.#configured(), rows, this.#vault !== undefined), rows.map((row) => row.key));
      },
      change: (change, context) => this.#change(change, context),
    });
    return true;
  }

  #configured(): Configured {
    return this.#control?.configured ?? this.#config.linear?.connections ?? {};
  }

  async #readRows(): Promise<LinearVaultRows | Readonly<{ failure: string }>> {
    if (this.#vault === undefined) return [];
    const reading = await readCredentialVault(this.#vault, linearVaultRowsSchema);
    return reading.kind === "rows" ? reading.rows : reading.kind === "missing" ? [] : { failure: reading.reason };
  }

  async #change(change: LinearConnectionChange, { response, live, signal }: SettingsChangeContext): Promise<void> {
    const control = this.#control!;
    const submitted = "key" in change ? [change.key] : [];
    const refused = () => reply(response, 403, { error: "Operator sign-in required" }, submitted);
    signal.throwIfAborted();
    if (!live()) return refused();
    if (control.loading()) return reply(response, 503, { error: "Linear connections are still loading" }, submitted);
    const rows = await this.#readRows();
    if (!live()) return refused();
    if ("failure" in rows) return reply(response, 503, { error: rows.failure }, submitted);
    const keys = [...submitted, ...rows.map((row) => row.key)];
    const answer = (code: number, body: Body) => reply(response, code, body, keys);
    if (change.operation !== "remove" && keys.some((key) => isLinearKey(key) && change.name.includes(key))) return answer(400, { error: "A connection name cannot contain a key" });
    const configured = control.configured;
    const blocked = refusal(change, configured, rows)
      ?? (change.operation === "add" && [...control.storedWorkspaces(change.name)].some((stored) => stored !== change.workspace)
        ? { code: 409, error: "This name tracks projects in another workspace" } : undefined);
    if (blocked !== undefined) return answer(blocked.code, { error: blocked.error });
    const next = rows.filter((row) => row.name !== change.name);
    if (change.operation !== "remove") {
      // A replacement keeps the stored workspace: a connection never moves to another one.
      const workspace = change.operation === "add" ? change.workspace : rows.find((row) => row.name === change.name)!.workspace;
      const verified = await this.#verify(change, workspace, signal);
      if (!live()) return refused();
      if ("error" in verified) return answer(verified.code, { error: verified.error });
      next.push(verified);
    }
    next.sort((first, second) => first.name.localeCompare(second.name));
    const failed = await this.#commit(rows, next, live, signal);
    if (failed !== undefined) return answer(failed.code, { error: failed.error });
    answer(200, listing(configured, next, true));
  }

  /** The row to store once Linear confirms the key for this workspace, or why it is refused. */
  async #verify(change: Extract<LinearConnectionChange, { key: string }>, workspace: string, signal: AbortSignal): Promise<LinearVaultRows[number] | Readonly<{ code: number; error: string }>> {
    const check = await LinearDriver.checkKey(this.#transport, change.key, signal);
    if (check.kind !== "confirmed") return check.kind === "denied" ? { code: 422, error: "Linear refused this key" } : { code: 502, error: "Linear did not confirm this key" };
    if (check.urlKey !== workspace) return { code: 422, error: "This key is for another Linear workspace" };
    return { name: change.name, workspace, organizationId: check.organizationId, key: change.key, generation: randomUUID(), checkedAt: this.#now().toISOString() };
  }

  /** Writes `next` through the runtime's change; returns why it failed if the sign-in lapsed or the vault refused or could not confirm the write. */
  async #commit(rows: LinearVaultRows, next: LinearVaultRows, live: () => boolean, signal: AbortSignal): Promise<Readonly<{ code: number; error: string }> | undefined> {
    let operatorLeft = false;
    try {
      await this.#control!.change(rows, next, () => {
        signal.throwIfAborted();
        operatorLeft = !live();
        if (operatorLeft) throw new Error("Operator sign-in required");
        return this.#vault!.write(JSON.stringify(next));
      });
    } catch (error) {
      if (operatorLeft) return { code: 403, error: "Operator sign-in required" };
      if (!(error instanceof ConfigPublicationError)) throw error;
      return { code: 503, error: error.outcome === "confirmed-refused" ? "Linear connection not saved" : "Linear connection save unconfirmed" };
    }
    return undefined;
  }
}
