import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  isLinearKey, LINEAR_CONNECTIONS_PATH, LINEAR_VAULT_MAX_ROWS, linearConnectionChangeSchema, linearVaultRowsSchema,
  type LinearConnectionChange, type LinearConnectionsResponse, type LinearVaultRows,
} from "@cairn/contract";
import { webhookSettingsSchema, type CairnConfig } from "@cairn/contract/config";
import { ConfigPublicationError } from "@cairn/contract/config-writer";
import type { AccessAssertionVerifier } from "./access/index.ts";
import { readCredentialVault, type CredentialVault } from "./credential-vault.ts";
import type { LinearWebhookRegistry } from "./linear-webhook-registry.ts";
import { retireLinearWebhook, setUpLinearWebhook, type Refusal } from "./linear-webhook-setup.ts";
import { LINEAR_WEBHOOK_PATH } from "./linear-webhook.ts";
import { replySettings, serveSettingsRoute, type SettingsChangeContext } from "./settings-http.ts";
import { LinearDriver, type LinearKeySource, type Transport } from "./tracked-work-linear.ts";
import type { LinearQuota } from "./tracked-work-linear-quota.ts";
type Body = LinearConnectionsResponse | Readonly<{ error: string }>;
type Configured = LinearConnectionsControl["configured"];
type Webhooks = LinearWebhookRegistry | undefined;

/** What Settings uses to change Linear connections. Each change runs alone, under the route's save flag and the vault's write lock. */
export type LinearConnectionsControl = Readonly<{
  configured: NonNullable<CairnConfig["sidecar"]["linear"]>["connections"];
  /** Reads a config connection's key from its file. */
  configKey(tokenPath: string): ReturnType<LinearKeySource>;
  /** The workspaces in the confirmed project URLs of items stored under this connection name. */
  storedWorkspaces(name: string): ReadonlySet<string>;
  /** True until the Settings vault has been read; changes are refused until then. */
  loading(): boolean;
  /** The stored webhooks; undefined on a host with no vault or no webhook settings. */
  webhooks: LinearWebhookRegistry | undefined;
  /**
   * Moves the reads from `prior` to `next` around `write`. A removed connection stops and its reads end before the
   * write; a failed write restores `prior`. Once the write commits, the rest runs regardless of what the client does.
   */
  change(prior: LinearVaultRows, next: LinearVaultRows, write: () => Promise<void>): Promise<void>;
}>;

/** The only response path for this route: a body containing any held key or webhook secret, raw, base64 or URL-encoded, leaves as an empty 500. */
function reply(response: ServerResponse, code: number, body: Body, keys: readonly string[]): void {
  const forms = keys.filter(isLinearKey).flatMap((key) => [key, Buffer.from(key).toString("base64"), encodeURIComponent(key)]);
  replySettings(response, code, body, (serialized) => forms.some((form) => serialized.includes(form)));
}

/** Whether the host config names this Settings row's connection or workspace and overrides it. */
const overridden = (configured: Configured, row: LinearVaultRows[number]) =>
  Object.hasOwn(configured, row.name) || Object.values(configured).some((connection) => connection.workspace === row.workspace);

const secretsOf = (webhooks: Webhooks) => webhooks?.signers().map(({ secret }) => secret) ?? [];

function listing(configured: Configured, rows: LinearVaultRows, writable: boolean, webhooks: Webhooks): LinearConnectionsResponse {
  const webhook = (name: string) => webhooks?.state(name) ?? null;
  return {
    writable,
    rows: [
      ...Object.entries(configured).map(([name, { workspace }]) => ({ name, workspace: workspace ?? null, source: "config" as const, checkedAt: null, webhook: webhook(name) })),
      ...rows.map((row) => ({ name: row.name, workspace: row.workspace, source: "settings" as const, checkedAt: row.checkedAt, webhook: overridden(configured, row) ? null : webhook(row.name) })),
    ],
  };
}

/** Why an add or a key replacement cannot go ahead before Linear is asked, or undefined when it can. */
function refusal(change: Exclude<LinearConnectionChange, { operation: "webhook" }>, { configured, storedWorkspaces }: LinearConnectionsControl, rows: LinearVaultRows): Refusal | undefined {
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
  if (rows.length >= LINEAR_VAULT_MAX_ROWS) return { code: 409, error: "Linear connection limit reached" };
  return [...storedWorkspaces(change.name)].some((workspace) => workspace !== change.workspace) ? { code: 409, error: "This name tracks projects in another workspace" } : undefined;
}

/** `/settings/linear-connections`: lists config and Settings connections, adds, replaces and removes Settings connections, and sets up a connection's webhook. */
export class LinearConnectionRoutes {
  readonly #state = { saving: false };
  readonly #config: CairnConfig["sidecar"];
  readonly #vault: CredentialVault | undefined;
  readonly #control: LinearConnectionsControl | undefined;
  readonly #transport: Transport;
  readonly #now: () => Date;
  readonly #webhookHostname: string | undefined;
  readonly #diagnostics: (message: unknown) => void;

  constructor(options: Readonly<{
    config: CairnConfig["sidecar"]; vault: CredentialVault | undefined; control: LinearConnectionsControl | undefined; quota: LinearQuota;
    webhookHostname: string | undefined; diagnostics: (message: unknown) => void; fetchRequest?: typeof fetch; now?: () => Date;
  }>) {
    this.#config = options.config;
    this.#vault = options.control === undefined ? undefined : options.vault;
    this.#control = options.control;
    this.#transport = { fetch: options.fetchRequest ?? fetch, quota: options.quota };
    this.#now = options.now ?? (() => new Date());
    this.#webhookHostname = options.webhookHostname?.toLowerCase();
    this.#diagnostics = options.diagnostics;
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
        const webhooks = this.#control?.webhooks;
        reply(answer, 200, listing(this.#configured(), rows, this.#vault !== undefined, webhooks), [...rows.map((row) => row.key), ...secretsOf(webhooks)]);
      },
      change: (change, context) => {
        if (verifier?.localSignIn === true && change.operation === "webhook" && context.live()) {
          reply(context.response, 403, { error: "Needs a web address" }, []);
          return Promise.resolve();
        }
        return this.#change(change, context);
      },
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
    const keys = [...submitted, ...rows.map((row) => row.key), ...secretsOf(control.webhooks)];
    const answer = (code: number, body: Body) => reply(response, code, body, keys);
    if (change.operation === "webhook") {
      const outcome = await this.#setUpWebhook(change.name, rows, keys, live, signal);
      return "error" in outcome ? answer(outcome.code, { error: outcome.error }) : answer(200, { ...listing(control.configured, rows, true, control.webhooks), ...outcome });
    }
    if (change.operation !== "remove" && keys.some((key) => isLinearKey(key) && change.name.includes(key))) return answer(400, { error: "A connection name cannot contain a key" });
    const configured = control.configured;
    const blocked = refusal(change, control, rows);
    if (blocked !== undefined) return answer(blocked.code, { error: blocked.error });
    const next = rows.filter((row) => row.name !== change.name);
    const outgoing = rows.find((row) => row.name === change.name);
    if (change.operation !== "remove") {
      // A replacement keeps the stored workspace: a connection never moves to another one.
      const workspace = change.operation === "add" ? change.workspace : outgoing!.workspace;
      const verified = await this.#verify(change, workspace, signal);
      if (!live()) return refused();
      if ("error" in verified) return answer(verified.code, { error: verified.error });
      next.push(verified);
    }
    next.sort((first, second) => first.name.localeCompare(second.name));
    let deleted = true;
    const failed = await this.#commit(rows, next, live, signal, async () => { deleted = await this.#retireWebhook(outgoing, next); });
    if (failed !== undefined) return answer(failed.code, { error: failed.error });
    answer(200, { ...listing(configured, next, true, control.webhooks), ...(deleted ? {} : { notice: "Webhook not deleted in Linear" as const }) });
  }

  /** Deletes the webhook of a connection removed from `next` or moved to another organization. False when Linear may still have it. */
  async #retireWebhook(outgoing: LinearVaultRows[number] | undefined, next: LinearVaultRows): Promise<boolean> {
    const { configured, webhooks } = this.#control!;
    // A row the host config overrides owns no webhook: the config's own connection keeps it.
    if (webhooks === undefined || outgoing === undefined || overridden(configured, outgoing) || next.some((row) => row.organizationId === outgoing.organizationId)) return true;
    // Until the stored webhooks are read, nothing says whether this connection has one.
    if (webhooks.blocked !== undefined) {
      this.#diagnostics(`The Linear webhook of ${outgoing.name}, if it has one, was not deleted in Linear: ${webhooks.blocked}.`);
      return false;
    }
    const signer = webhooks.signers().find(({ connectionId }) => connectionId === outgoing.name);
    return signer === undefined || retireLinearWebhook(webhooks, this.#transport, outgoing.key, signer, this.#diagnostics);
  }

  /** Checks everything the host can answer itself, then sets the webhook up. Adds each secret it reads or makes to `held`. */
  async #setUpWebhook(name: string, rows: LinearVaultRows, held: string[], live: () => boolean, signal: AbortSignal): Promise<Refusal | Pick<LinearConnectionsResponse, "notice">> {
    const { configured, webhooks, configKey } = this.#control!;
    const inConfig = Object.hasOwn(configured, name) ? configured[name] : undefined;
    const row = rows.find((candidate) => candidate.name === name);
    if (inConfig === undefined && row === undefined) return { code: 409, error: "Reload Linear connections" };
    if (inConfig === undefined && overridden(configured, row!)) return { code: 409, error: "This connection is set in the host config" };
    const workspace = inConfig === undefined ? row!.workspace : inConfig.workspace;
    if (workspace === undefined) return { code: 409, error: `Set sidecar.linear.connections.${name}.workspace first` };
    const settings = this.#config.webhooks as Readonly<{ port?: unknown; linear?: Readonly<{ connectionId?: unknown; organizationId?: unknown }> | null }> | undefined;
    if (webhooks === undefined || !webhookSettingsSchema.shape.port.safeParse(settings?.port).success) return { code: 409, error: "Set sidecar.webhooks.port first" };
    const hostname = this.#webhookHostname ?? "";
    const address = `https://${hostname}${LINEAR_WEBHOOK_PATH}`;
    if (!hostname.includes(".") || !URL.canParse(address) || new URL(address).hostname !== hostname) return { code: 409, error: "Set tunnel.webhookHostname first" };
    if (webhooks.blocked !== undefined) return { code: 503, error: webhooks.blocked };
    const reading = inConfig === undefined ? { kind: "key" as const, key: row!.key } : await configKey(inConfig.tokenPath);
    if (reading.kind !== "key") return { code: 503, error: "Linear key file unreadable" };
    held.push(reading.key);
    // The block counts even when its secret file did not load, or its organization is not valid.
    const block = settings?.linear;
    return setUpLinearWebhook({ registry: webhooks, transport: this.#transport, key: reading.key, workspace, confirmed: inConfig === undefined ? row!.organizationId : undefined, address, live, signal, now: this.#now,
      inConfig: (organizationId) => block != null && (block.connectionId === name || String(block.organizationId).toLowerCase() === organizationId),
      onSecret: (secret) => { held.push(secret); } });
  }

  /** The row to store once Linear confirms the key for this workspace, or why it is refused. */
  async #verify(change: Extract<LinearConnectionChange, { key: string }>, workspace: string, signal: AbortSignal): Promise<LinearVaultRows[number] | Refusal> {
    const check = await LinearDriver.checkKey(this.#transport, change.key, signal);
    if (check.kind !== "confirmed") return check.kind === "denied" ? { code: 422, error: "Linear refused this key" } : { code: 502, error: "Linear did not confirm this key" };
    if (check.urlKey !== workspace) return { code: 422, error: "This key is for another Linear workspace" };
    return { name: change.name, workspace, organizationId: check.organizationId, key: change.key, generation: randomUUID(), checkedAt: this.#now().toISOString() };
  }

  /** Writes `next` through the runtime's change, then runs `afterWrite` before the reads move on; returns why it failed if the sign-in lapsed or the vault refused or could not confirm the write. */
  async #commit(rows: LinearVaultRows, next: LinearVaultRows, live: () => boolean, signal: AbortSignal, afterWrite: () => Promise<void>): Promise<Refusal | undefined> {
    let operatorLeft = false;
    try {
      await this.#control!.change(rows, next, async () => {
        signal.throwIfAborted();
        operatorLeft = !live();
        if (operatorLeft) throw new Error("Operator sign-in required");
        await this.#vault!.write(JSON.stringify(next));
        await afterWrite();
      });
    } catch (error) {
      if (operatorLeft) return { code: 403, error: "Operator sign-in required" };
      if (!(error instanceof ConfigPublicationError)) throw error;
      return { code: 503, error: error.outcome === "confirmed-refused" ? "Linear connection not saved" : "Linear connection save unconfirmed" };
    }
    return undefined;
  }
}
