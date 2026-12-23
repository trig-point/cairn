import { linearWebhookRowsSchema, type LinearWebhookRow } from "@cairn/contract";
import { readCredentialVault, type CredentialVault } from "./credential-vault.ts";
import type { WebhookSigner } from "./linear-webhook.ts";

/** `unknown` when Linear has no such webhook or will not show it to this key; `quota` when the hourly budget had no room to ask. */
export type WebhookRead =
  | Readonly<{ kind: "read"; paused: boolean }>
  | Readonly<{ kind: "unknown" }>
  | Readonly<{ kind: "quota" | "failed"; reason: string }>;

export type WebhookReader = Readonly<{ readWebhook(webhookId: string, signal: AbortSignal): Promise<WebhookRead> }>;

export const readsWebhooks = <Driver extends object>(driver: Driver): driver is Driver & WebhookReader => "readWebhook" in driver;

type Signer = Required<WebhookSigner>;
/** The part of the reconciled connections that says whose each stored webhook is. */
type Connections = Readonly<{ connections: readonly Readonly<{ connectionId: string; workspace?: string }>[]; organizations: ReadonlyMap<string, string> }>;
type RegistryOptions = Readonly<{ vault: CredentialVault; retryMs: number; schedule: (delayMs: number, callback: () => void) => () => void; diagnostics: (message: unknown) => void; onLoaded: () => void }>;
type Running = Readonly<{ cancel: AbortController; done: Promise<void> }>;

/** The longest wait between two reads of a vault that does not answer. */
const VAULT_RETRY_CEILING_MS = 3_600_000;

/**
 * The stored Linear webhooks, held in memory for the receiver, which checks signatures against them, and for the poll,
 * which asks Linear whether each is still on. Each row belongs to the one connection of its organization.
 */
export class LinearWebhookRegistry {
  readonly #options: RegistryOptions;
  #rows: readonly LinearWebhookRow[] | undefined;
  #connections: Connections;
  /** False until the Settings connections are known, so a row with no connection yet is not reported as stranded. */
  #complete = false;
  #signers: readonly Signer[] = [];
  readonly #stranded = new Set<string>();
  /** The webhook that each connection's last answered read found turned off. */
  readonly #paused = new Map<string, string>();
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

  signers(): readonly Signer[] {
    return this.#signers;
  }

  /** The connections whose webhook Linear has turned off. */
  paused(): readonly string[] {
    return this.#signers.filter(({ connectionId, webhookId }) => this.#paused.get(connectionId) === webhookId).map(({ connectionId }) => connectionId);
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
        this.#rows = reading.kind === "rows" ? reading.rows.filter((row) => "secret" in row) : [];
        this.#resolve();
        onLoaded();
      }
      if (reading.kind === "rows" || reading.kind === "missing") return;
      if (reading.reason !== this.#lastFailure) diagnostics(`Linear webhooks from Settings are off: ${reading.reason}.`);
      this.#lastFailure = reading.reason;
      this.#retryCancel = schedule(Math.min(retryMs * 2 ** this.#failures, VAULT_RETRY_CEILING_MS), () => this.load());
      this.#failures += 1;
    }).catch(diagnostics);
  }

  /** Asks Linear for the connection's webhook, joining a read already running. A failed read keeps the last state. */
  read(connectionId: string, reader: WebhookReader, shutdown: AbortSignal): Promise<void> {
    const running = this.#running.get(connectionId);
    const signer = this.#signers.find((candidate) => candidate.connectionId === connectionId);
    if (running !== undefined || signer === undefined) return running?.done ?? Promise.resolve();
    const cancel = new AbortController();
    const signal = AbortSignal.any([shutdown, cancel.signal]);
    const done = reader.readWebhook(signer.webhookId, signal).then((read) => {
      if (signal.aborted) return;
      if (read.kind === "failed") this.#options.diagnostics(`Linear webhook of ${connectionId} could not be read: ${read.reason}.`);
      if (read.kind === "read" && read.paused) this.#paused.set(connectionId, signer.webhookId);
      else if (read.kind === "read" || read.kind === "unknown") this.#paused.delete(connectionId);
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
    this.#paused.delete(connectionId);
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
    this.#signers = (this.#rows ?? []).flatMap(({ organizationId, workspace, webhookId, secret }) => {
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
