import type { LinearQuotaKind } from "./tracked-work-linear-quota.ts";
import { randomUUID } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { LINEAR_VAULT_MAX_ROWS, linearWebhookRowsSchema, type LinearWebhookRows, type LinearWebhookState } from "@cairn/contract";
import { readCredentialVault, type CredentialVault } from "./credential-vault.ts";
import type { WebhookSigner } from "./linear-webhook.ts";

/** `unknown` when Linear has no such webhook or will not show it to this key; `quota` when the hourly budget had no room to ask. */
export type WebhookRead =
  | Readonly<{ kind: "read"; paused: boolean }>
  | Readonly<{ kind: "unknown" }>
  | Readonly<{ kind: "quota" | "failed"; reason: string }>;

export type WebhookReader = Readonly<{ readWebhook(webhookId: string, signal: AbortSignal, kind?: LinearQuotaKind): Promise<WebhookRead> }>;

export const readsWebhooks = <Driver extends object>(driver: Driver): driver is Driver & WebhookReader => "readWebhook" in driver;

type Signer = Required<WebhookSigner>;
/** The part of the reconciled connections that says whose each stored webhook is. */
type Connections = Readonly<{ connections: readonly Readonly<{ connectionId: string; workspace?: string }>[]; organizations: ReadonlyMap<string, string> }>;
type RegistryOptions = Readonly<{ vault: CredentialVault; retryMs: number; schedule: (delayMs: number, callback: () => void) => () => void; diagnostics: (message: unknown) => void; onLoaded: () => void }>;
type Running = Readonly<{ cancel: AbortController; done: Promise<void> }>;

/** Carries the one-time value that Settings sends to the public address. */
export const WEBHOOK_PROBE_HEADER = "cairn-webhook-probe";

/** The longest wait between two reads of a vault that does not answer. */
const VAULT_RETRY_CEILING_MS = 3_600_000;

/**
 * The stored Linear webhooks, held in memory for the receiver, which checks signatures against them, and for the poll,
 * which asks Linear whether each is still on. Each row belongs to the one connection of its organization. After the
 * first read this is the vault's only writer.
 */
export class LinearWebhookRegistry {
  readonly #options: RegistryOptions;
  #rows: LinearWebhookRows | undefined;
  #connections: Connections;
  /** False until the Settings connections are known, so a row with no connection yet is not reported as stranded. */
  #complete = false;
  #signers: readonly Signer[] = [];
  readonly #stranded = new Set<string>();
  /** By webhook ID, whether Linear's last answer had it on. */
  readonly #enabled = new Map<string, boolean>();
  /** The webhook being created, which checks signatures but is not read until Linear has answered the create. */
  #creating: string | undefined;
  #probe: { readonly nonce: string; seen: boolean } | undefined;
  readonly #running = new Map<string, Running>();
  #loading: Promise<void> | undefined;
  #retryCancel: (() => void) | undefined;
  #failures = 0;
  #lastFailure: string | undefined;
  #stopped = false;

  constructor(options: RegistryOptions, connections: Connections) {
    this.#options = options;
    this.#connections = connections;
  }

  /** True until the vault has been read; a corrupt vault counts as read and empty. */
  get loading(): boolean {
    return this.#rows === undefined;
  }

  /** Why the stored webhooks cannot be changed now, or undefined when they can. */
  get blocked(): string | undefined {
    return this.#lastFailure ?? (this.loading ? "Linear webhooks are still loading" : undefined);
  }

  signers(): readonly Signer[] {
    return this.#signers;
  }

  rowsOf(organizationId: string): LinearWebhookRows {
    return (this.#rows ?? []).filter((row) => row.organizationId === organizationId);
  }

  state(connectionId: string): LinearWebhookState {
    const signer = this.#signers.find((candidate) => candidate.connectionId === connectionId);
    if (signer === undefined) return this.blocked === undefined ? "none" : "unknown";
    const enabled = this.#enabled.get(signer.webhookId);
    return enabled === undefined ? "unknown" : enabled ? "on" : "paused";
  }

  mark(webhookId: string, enabled: boolean): void {
    this.#enabled.set(webhookId, enabled);
  }

  /** Runs one create; its webhook is not read meanwhile, so a "not found" that is about to change is never shown. */
  async creating<Outcome>(webhookId: string, create: () => Promise<Outcome>): Promise<Outcome> {
    this.#creating = webhookId;
    try { return await create(); }
    finally { this.#creating = undefined; }
  }

  /** True only when `send` gets a 401 for a one-time value that this process's own route answered with 401. */
  async reached(send: (nonce: string) => Promise<number>): Promise<boolean> {
    const probe = { nonce: randomUUID(), seen: false };
    this.#probe = probe;
    try { return await send(probe.nonce) === 401 && probe.seen; }
    catch (error) {
      this.#options.diagnostics(`The webhook address could not be reached: ${error instanceof Error ? error.message : String(error)}.`);
      return false;
    }
    finally { this.#probe = undefined; }
  }

  observe(headers: IncomingHttpHeaders, status: number): void {
    if (this.#probe !== undefined && status === 401 && headers[WEBHOOK_PROBE_HEADER] === this.#probe.nonce) this.#probe.seen = true;
  }

  /**
   * Changes the stored rows under the vault's write lock and uses them once saved; a change that answers undefined is
   * called off. Returns why the rows may not be saved.
   */
  async save(change: (rows: LinearWebhookRows) => LinearWebhookRows | undefined): Promise<string | undefined> {
    const { vault, diagnostics } = this.#options;
    const held = this.#rows;
    if (held === undefined || this.blocked !== undefined) return this.blocked;
    let lock: Awaited<ReturnType<CredentialVault["takeWriteLock"]>>;
    try {
      lock = await vault.takeWriteLock();
      if (lock === undefined) return "Another Linear save is in progress";
      const reading = await readCredentialVault(vault, linearWebhookRowsSchema);
      if (reading.kind === "corrupt" || reading.kind === "unavailable") return reading.reason;
      if (reading.kind === "missing" && held.length > 0) diagnostics("The stored Linear webhooks were missing and are saved again.");
      const rows = change(reading.kind === "rows" ? reading.rows : held);
      if (rows === undefined) return "Linear webhook change called off";
      if (rows.length > LINEAR_VAULT_MAX_ROWS) return "Linear webhook limit reached";
      await vault.write(JSON.stringify(rows));
      this.#rows = rows;
      this.#resolve();
      return undefined;
    } catch (error) {
      // Only the kind of failure: a failed write's message could hold the rows.
      diagnostics(`Linear webhooks may not be saved: ${error instanceof Error ? error.name : "unknown failure"}.`);
      return "Linear webhook save unconfirmed";
    } finally {
      lock?.release();
    }
  }

  /** The connections whose webhook Linear has turned off. */
  paused(): readonly string[] {
    return this.#signers.filter(({ webhookId }) => this.#enabled.get(webhookId) === false).map(({ connectionId }) => connectionId);
  }

  /** Takes the connections of the vault's first answer or a Settings change. */
  connect(connections: Connections): void {
    this.#connections = connections;
    this.#complete = true;
    this.#resolve();
  }

  /** Reads the vault once, and again later when it did not answer or could not be read. */
  load(): void {
    const { vault, retryMs, schedule, diagnostics, onLoaded } = this.#options;
    this.#loading = readCredentialVault(vault, linearWebhookRowsSchema).then((reading) => {
      if (this.#stopped) return;
      if (reading.kind !== "unavailable") {
        this.#rows = reading.kind === "rows" ? reading.rows : [];
        this.#resolve();
        onLoaded();
      }
      if (reading.kind === "rows" || reading.kind === "missing") {
        this.#lastFailure = undefined;
        return;
      }
      if (reading.reason !== this.#lastFailure) diagnostics(`Linear webhooks from Settings are off: ${reading.reason}.`);
      this.#lastFailure = reading.reason;
      this.#retryCancel = schedule(Math.min(retryMs * 2 ** this.#failures, VAULT_RETRY_CEILING_MS), () => this.load());
      this.#failures += 1;
    }).catch(diagnostics);
  }

  /** Asks Linear for the connection's webhook, joining a read already running. A failed read keeps the last state. */
  read(connectionId: string, reader: WebhookReader, shutdown: AbortSignal, kind: LinearQuotaKind = "single"): Promise<void> {
    const running = this.#running.get(connectionId);
    const signer = this.#signers.find((candidate) => candidate.connectionId === connectionId);
    if (running !== undefined || signer === undefined || signer.webhookId === this.#creating) return running?.done ?? Promise.resolve();
    const cancel = new AbortController();
    const signal = AbortSignal.any([shutdown, cancel.signal]);
    const done = reader.readWebhook(signer.webhookId, signal, kind).then((read) => {
      if (signal.aborted) return;
      if (read.kind === "failed") this.#options.diagnostics(`Linear webhook of ${connectionId} could not be read: ${read.reason}.`);
      if (read.kind === "read") this.#enabled.set(signer.webhookId, !read.paused);
      else if (read.kind === "unknown") this.#enabled.delete(signer.webhookId);
    }).finally(() => {
      if (this.#running.get(connectionId)?.cancel === cancel) this.#running.delete(connectionId);
    });
    this.#running.set(connectionId, { cancel, done });
    return done;
  }

  /** Drops the connection's webhook state at once and aborts its read; resolves when that read has ended. */
  forget(connectionId: string): Promise<void> {
    const running = this.#running.get(connectionId);
    this.#running.delete(connectionId);
    for (const signer of this.#signers) if (signer.connectionId === connectionId) this.#enabled.delete(signer.webhookId);
    running?.cancel.abort();
    return running?.done ?? Promise.resolve();
  }

  /** Cancels the retry and resolves when a vault read in flight has ended. */
  stop(): Promise<void> {
    this.#stopped = true;
    this.#retryCancel?.();
    return this.#loading ?? Promise.resolve();
  }

  /** A row whose organization has no connection, or several, checks no delivery; it stays stored and is logged once. */
  #resolve(): void {
    const { connections, organizations } = this.#connections;
    this.#signers = (this.#rows ?? []).flatMap((row) => {
      if (!("secret" in row)) return [];
      const { organizationId, workspace, webhookId, secret } = row;
      const owners = connections.filter((connection) => {
        const known = organizations.get(connection.connectionId);
        return known === undefined ? connection.workspace === workspace : known === organizationId;
      });
      const [owner] = owners;
      if (owner !== undefined && owners.length === 1) {
        this.#stranded.delete(webhookId);
        return [{ connectionId: owner.connectionId, organizationId, webhookId, secret }];
      }
      if (this.#complete && !this.#stranded.has(webhookId)) {
        this.#stranded.add(webhookId);
        this.#options.diagnostics(`Linear webhook ${webhookId} is not used: no single connection is for its workspace.`);
      }
      return [];
    });
  }
}
