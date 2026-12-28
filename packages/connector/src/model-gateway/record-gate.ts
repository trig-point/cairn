import { watch, type FSWatcher } from "node:fs";
import { basename, dirname } from "node:path";
import type { ConfigEnvironment } from "@cairn/contract/config";
import { dropSettledGatewayStop, gatewaysRunOn, noteAnnouncedGateways, readGatewayStanding, resolveHostRecordPaths, type GatewayStanding, type GatewayWord } from "@cairn/contract/host-record";
import { systemClock, type RelayClock } from "@cairn/model-relay";
import type { ProviderUsageOptions } from "../uplink/provider-usage.ts";

const FIRST_RETRY_MILLISECONDS = 5_000;
const LONGEST_RETRY_MILLISECONDS = 5 * 60_000;
const PORTS_FAILED = "The gateway ports did not open.";

/** What the connector runs of the gateways: everything, the relay check of a move, or nothing and why. */
export type GatewayAccess = Readonly<{ kind: "serves" }> | Readonly<{ kind: "relay-check" | "closed"; line: string }>;

export type GatewayRecordGateOptions = Readonly<{
  environment: ConfigEnvironment;
  nodeId: string;
  onDiagnostic: (message: string) => void;
  clock?: RelayClock;
  watchFolder?: typeof watch;
}>;

function accessFor(standing: Exclude<GatewayStanding, { kind: "unreadable" }>): GatewayAccess {
  if (standing.kind === "serves" || standing.kind === "no-entry") return { kind: "serves" };
  return { kind: standing.kind, line: standing.kind === "closed" ? gatewaysRunOn(standing.machine) : "Gateways are moving." };
}

/** Why a seat of this gateway machine gets no way to the gateway now, or undefined. An unread record opens nothing. */
export async function readGatewayRefusal(environment: ConfigEnvironment = process.env): Promise<string | undefined> {
  const standing = await readGatewayStanding(environment);
  if (standing.kind === "unreadable") return `Can't read ${standing.path}.`;
  const access = accessFor(standing);
  return access.kind === "serves" ? undefined : access.line;
}

/**
 * Holds what the operator's record lets this gateway machine run, and applies each change in turn.
 * A record that can't be read closes nothing that runs; before the first good read, nothing opens.
 */
export class GatewayRecordGate {
  private readonly options: GatewayRecordGateOptions;
  private access: GatewayAccess | undefined;
  private apply: (access: GatewayAccess) => Promise<void> = () => Promise.resolve();
  private turn: Promise<void> = Promise.resolve();
  private watcher: FSWatcher | undefined;
  private retry: unknown;
  private retryDelay = FIRST_RETRY_MILLISECONDS;
  private stopped = false;
  private started = false;
  private readonly logged = new Set<string>();
  /** The host's word for another machine, held until the record settles it, saved or not. */
  private word: GatewayWord | undefined;
  private unread: string | undefined;
  /** Set while the last apply hasn't finished, so the same access is applied again. */
  private unapplied = false;

  public constructor(options: GatewayRecordGateOptions) {
    this.options = options;
  }

  /** Why nothing of the gateways is used here now, or undefined while this machine carries them. */
  public held(): string | undefined {
    // Nothing is opened before `start`, so there is nothing to hold yet.
    if (!this.started) return undefined;
    if (this.access === undefined) return this.unread ?? `Can't read ${resolveHostRecordPaths(this.options.environment).recordPath}.`;
    return this.access.kind === "serves" ? undefined : this.access.line;
  }

  /** Reads the record and applies it before returning; a failure to open is the caller's, as at any start. */
  public async start(apply: (access: GatewayAccess) => Promise<void>): Promise<void> {
    this.apply = apply;
    this.started = true;
    this.watchRecord();
    let failed: Readonly<{ error: unknown }> | undefined;
    await this.next(async () => { failed = await this.read(); });
    if (failed !== undefined) throw failed.error;
  }

  /** The record may have changed: a file event, a new contact with the host, or the retry of an unread one. */
  public refresh(): Promise<void> {
    return this.next(async () => { await this.read(); }).catch((error: unknown) => {
      this.options.onDiagnostic(`model gateway: the record's change was not applied (${reasonOf(error)})`);
    });
  }

  /** The host's numbered word at a contact. Without a number it says nothing. */
  public heard(machine: string | undefined, number: number | undefined): Promise<void> {
    if (machine !== undefined && number !== undefined && machine !== this.options.nodeId && number >= (this.word?.number ?? 0)) {
      this.word = { machine, number };
    }
    return this.refresh();
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    this.watcher?.close();
    if (this.retry !== undefined) this.clock().clearTimeout(this.retry);
    await this.turn;
  }

  private next(work: () => Promise<void>): Promise<void> {
    const done = this.turn.then(async () => { if (!this.stopped) await work(); });
    this.turn = Promise.allSettled([done]).then(() => undefined);
    return done;
  }

  /** Returns an opening's failure, which only the first start hands on. Whatever is left undone plans the next try. */
  private async read(): Promise<Readonly<{ error: unknown }> | undefined> {
    const standing = await readGatewayStanding(this.options.environment, this.options.nodeId, this.word);
    if (standing.kind === "unreadable") {
      this.scheduleRetry();
      if (this.access === undefined) {
        this.unread = `Can't read ${standing.path}.`;
        this.logOnce(`model gateway: stays closed, can't read ${standing.path}: ${standing.cause}`);
      } else if (this.unapplied) await this.turnTo(this.access);
      return undefined;
    }
    try {
      return await this.turnTo(accessFor(standing));
    } finally {
      // Saved only after the ports are closed.
      await this.settleStop();
      if (this.retry === undefined) this.retryDelay = FIRST_RETRY_MILLISECONDS;
    }
  }

  private async turnTo(access: GatewayAccess): Promise<Readonly<{ error: unknown }> | undefined> {
    const before = this.access;
    const same = before?.kind === access.kind && (before.kind === "serves" || access.kind !== "serves" && before.line === access.line);
    if (same && !this.unapplied) return undefined;
    // Held from here on, so nothing is launched while the ports close.
    this.access = access;
    if (!same && access.kind !== "serves") this.options.onDiagnostic(`model gateway: ${access.kind === "closed" ? "closed" : "relay check only"}. ${access.line}`);
    try {
      await this.run(access);
    } catch (error: unknown) {
      // A closing is never undone; an opening that failed closes what it opened and is tried again.
      this.scheduleRetry();
      if (access.kind === "closed") throw error;
      this.access = { kind: "closed", line: PORTS_FAILED };
      this.options.onDiagnostic(`model gateway: closed. ${PORTS_FAILED} (${reasonOf(error)})`);
      await this.run(this.access);
      return { error };
    }
    if (!same && access.kind === "serves" && before !== undefined) this.options.onDiagnostic("model gateway: serving again");
    return undefined;
  }

  private async run(access: GatewayAccess): Promise<void> {
    this.unapplied = true;
    await this.apply(access);
    this.unapplied = false;
  }

  /** Saves the word still standing, then drops a saved stop the record has settled. */
  private async settleStop(): Promise<void> {
    const word = this.word;
    try {
      if (word !== undefined) {
        const said = await noteAnnouncedGateways(word, this.options.nodeId, this.options.environment);
        if (said === "lower") this.logOnce(`model gateway: the host still announces ${word.machine} (number ${String(word.number)})`);
        if (said !== "stops" && this.word === word) this.word = undefined;
      }
      if (await dropSettledGatewayStop(this.options.environment) === "unread") this.scheduleRetry();
    } catch (error: unknown) {
      this.logOnce(`model gateway: the host's gateway machine was not saved (${reasonOf(error)})`);
      this.scheduleRetry();
    }
  }

  private scheduleRetry(): void {
    if (this.stopped || this.retry !== undefined) return;
    const delay = this.retryDelay;
    this.retryDelay = Math.min(delay * 2, LONGEST_RETRY_MILLISECONDS);
    this.retry = this.clock().setTimeout(() => {
      this.retry = undefined;
      void this.refresh();
    }, delay);
  }

  private watchRecord(): void {
    const { recordPath, gatewayFaultPath } = resolveHostRecordPaths(this.options.environment);
    const names = new Set([basename(recordPath), basename(gatewayFaultPath)]);
    const reportUnwatched = (error: unknown) => {
      this.logOnce(`model gateway: the host record is not watched (${reasonOf(error)}); it is read again at each contact with the host`);
    };
    try {
      // The files are replaced whole, so their folder is what stays watched.
      this.watcher = (this.options.watchFolder ?? watch)(dirname(recordPath), (_event, name) => {
        if (name === null || names.has(name)) void this.refresh();
      });
      this.watcher.on("error", reportUnwatched);
    } catch (error: unknown) {
      reportUnwatched(error);
    }
  }

  private clock(): RelayClock {
    return this.options.clock ?? systemClock;
  }

  private logOnce(message: string): void {
    if (this.logged.has(message)) return;
    this.logged.add(message);
    this.options.onDiagnostic(message);
  }
}

type Readers = ProviderUsageOptions["readers"];

function heldReader<Source, Witness extends Readonly<{ read(signal: AbortSignal): unknown; isCurrent(signal: AbortSignal): Promise<boolean> }>>(
  open: (source: Source, signal: AbortSignal) => Promise<Witness | undefined>, held: () => boolean) {
  return async (source: Source, signal: AbortSignal) => {
    // No witness is reported as a failed read.
    const witness = held() ? undefined : await open(source, signal);
    return witness === undefined ? undefined : {
      read: (reading: AbortSignal) => witness.read(reading) as ReturnType<Witness["read"]>,
      isCurrent: async (current: AbortSignal) => !held() && await witness.isCurrent(current),
    };
  };
}

/** A machine that doesn't carry the gateways opens no usage source of them. */
export function heldUsageReaders({ claude, codex }: Readers, held: () => boolean): Readers {
  return {
    ...(claude === undefined ? {} : { claude: heldReader(claude, held) }),
    ...(codex === undefined ? {} : { codex: heldReader(codex, held) }),
  };
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
