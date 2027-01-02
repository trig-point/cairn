import type { TrackedItem, TrackedState } from "@cairn/contract/tracked-work";
import { deriveAttention } from "./tracked-work-attention.ts";
import type { MirrorFailure, MirrorSettings, MirrorUpdate, MirrorWrite, TrackerMirror } from "./tracked-work-drivers.ts";
import { hasPlan } from "./tracked-work-keel-notes.ts";
import { mirrorTarget } from "./tracked-work-linear-mirror.ts";
import { neglectWindows } from "./tracked-work-page.ts";
import type { DeriveInput } from "./tracked-work-state.ts";
import type { MirrorChange, MirrorRow, MirrorTuple, TrackedWorkStore } from "./tracked-work-store.ts";

const STATE_LABELS: Readonly<Record<TrackedState, string>> = {
  abandoned: "Abandoned", "not-started": "Not started", "in-progress": "In progress", "in-review": "In review",
  done: "Done", missing: "Missing", "not-read-yet": "Not read yet",
};
const ET_DATE = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", year: "numeric" });
/** Two reads, the status write, the health read, the create and its readback; catalog pages are counted apart. */
const ATTEMPT_SENDS = 6;
const FAILURE_KINDS: ReadonlySet<string> = new Set(["deferred", "transient", "failed"]);

/**
 * Stages the item's desired tuple from one evaluation: the state and the attention come from the same evidence, time and
 * policy. Lane claims are left out, since they change only the owner, which is not mirrored. An unlisted project withdraws
 * the row, and nothing is staged while the latest project or membership attempt failed.
 */
export function stageItemMirror(store: TrackedWorkStore, settings: MirrorSettings | undefined, input: DeriveInput, state: TrackedState): void {
  const { item, evidence } = input;
  const prior = store.mirrorRow(item.itemId);
  if (settings === undefined || !settings.projects.includes(item.projectRef.externalId)) {
    if (prior !== undefined && !prior.withdrawn) store.withdrawMirror(item.itemId);
    return;
  }
  if ([evidence.project[0], evidence.membership[0]].some((row) => row?.latest.outcome === "failed")) return;
  if (state === "done" && store.hasPendingTicketMoves(item.projectRef, "merge", input.evaluatedAt, input.policy.refreshIntervalMs.membership)) return;
  const { staleness, work } = deriveAttention({ ...input, neglectWindowMs: neglectWindows(), claims: [] });
  // The plan's order needs lane facts, which the mirror leaves out, so it names no next step for a plan.
  const planned = hasPlan(item, evidence);
  const tuple: MirrorTuple = { targetStatusId: settings.statuses[state] ?? null, state, nextStep: planned ? null : work?.nextStep?.identifier ?? null, stale: staleness.status === "stale" };
  // Progress resumed: the published tuple was stale and progress has landed since it was confirmed.
  const resumed = prior?.confirmedTuple?.stale === true && !tuple.stale && staleness.anchor === "progress"
    && prior.confirmedAt !== null && Date.parse(staleness.anchorAt) > Date.parse(prior.confirmedAt);
  const body = [
    `State: ${STATE_LABELS[state]}`,
    ...(planned ? [] : [`Next step: ${tuple.nextStep ?? "none"}`]),
    tuple.stale ? `Stale: no progress since ${ET_DATE.format(new Date(staleness.anchorAt))} (ET)` : "Not stale",
    ...(resumed ? ["Progress resumed"] : []),
  ].join("\n");
  store.stageMirror(item.itemId, tuple, body);
}

export type MirrorDrain = Readonly<{ store: TrackedWorkStore; mirror: TrackerMirror; connectionId: string; now: () => Date; intervalMs: number; signal: AbortSignal }>;
type Entry = Readonly<{ row: MirrorRow; item: TrackedItem; rank: 0 | 1 | 2 }>;
/** `next` moves to the next row; `stop` ends the drain; `catalog` skips the rows that need the status catalog. */
type Next = "next" | "stop" | "catalog";

/**
 * One drain of a connection's rows: pending rows and withdrawn rows' unresolved sends, then failed rows due a retry, then
 * synced rows due a drift check, oldest attempt first. A deferral ends the drain and records nothing.
 */
export async function drainMirrors(drain: MirrorDrain): Promise<void> {
  const due = (at: string | null): boolean => at === null || drain.now().getTime() - Date.parse(at) >= drain.intervalMs;
  const entries = drain.store.listMirrors().flatMap((row): Entry[] => {
    const item = drain.store.item(row.itemId);
    if (item?.projectRef.connectionId !== drain.connectionId) return [];
    if (row.desired.state === "done" && !row.withdrawn && drain.store.hasPendingTicketMoves(item.projectRef, "merge", drain.now().getTime(), drain.intervalMs)) return [];
    const retry = (row.outcome === "failed" || row.reason === "mapped-status-invalid") && due(row.attemptedAt);
    const rank = row.withdrawn || row.outcome === "pending" ? 0 : retry ? 1 : row.outcome === "synced" && due(row.driftCheckedAt ?? row.confirmedAt) ? 2 : null;
    return rank === null ? [] : [{ row, item, rank }];
  });
  const since = ({ row, rank }: Entry): number => Date.parse((rank === 2 ? row.driftCheckedAt ?? row.confirmedAt : row.attemptedAt) ?? "") || 0;
  entries.sort((left, right) => left.rank - right.rank || since(left) - since(right));
  let catalogDown = false;
  for (const entry of entries) {
    if (drain.signal.aborted) return;
    if (catalogDown && entry.rank !== 2 && !entry.row.withdrawn) continue;
    const next = entry.rank === 2 ? await checkDrift(drain, entry) : await new Attempt(drain, entry).run();
    if (next === "stop") return;
    if (next === "catalog") catalogDown = true;
  }
}

/** A drifted status moves the row to pending with its update still confirmed, so the repair sets the status and posts nothing. */
async function checkDrift(drain: MirrorDrain, entry: Entry): Promise<Next> {
  const { row } = entry;
  const read = await drain.mirror.readProject(entry.item.projectRef.externalId, drain.signal, "poll");
  if (drain.signal.aborted || read.kind === "deferred") return "stop";
  if (read.kind === "transient") return "next";
  const at = drain.now().toISOString();
  const project = read.kind === "read" ? read.project : null;
  const failure = project === null ? (read as MirrorFailure).reason : project.id === row.projectId ? null : "project-changed";
  const change: MirrorChange = failure !== null ? { outcome: "failed", reason: failure, attemptedAt: at, driftCheckedAt: at }
    : project?.statusId === row.desired.targetStatusId ? { driftCheckedAt: at }
      : { outcome: "pending", reason: null, statusConfirmed: false, driftCheckedAt: at };
  const written = drain.store.checkpointMirror(row.itemId, row.version, row.step, change);
  if (written.kind !== "written") return written.kind === "busy" ? "stop" : "next";
  if (written.row.outcome !== "pending") return "next";
  const repaired = await new Attempt(drain, { ...entry, row: written.row }).run();
  return repaired === "catalog" ? "next" : repaired;
}

class Halt extends Error {
  readonly next: Next;

  constructor(next: Next) {
    super(next);
    this.next = next;
  }
}

const isFailure = (result: Readonly<{ kind: string }>): result is MirrorFailure => FAILURE_KINDS.has(result.kind);

/**
 * One attempt on one version: read the project and the update, set the status if it differs, re-read health and create the
 * update only on confirmed absence, then read back. Each mutation's sent marker is written before it leaves.
 */
class Attempt {
  readonly #drain: MirrorDrain;
  readonly #ref: string;
  readonly #startedAt: string;
  #row: MirrorRow;
  #sends = 0;
  #retried = false;

  constructor(drain: MirrorDrain, entry: Entry) {
    this.#drain = drain;
    this.#row = entry.row;
    this.#ref = entry.item.projectRef.externalId;
    this.#startedAt = drain.now().toISOString();
  }

  async run(): Promise<Next> {
    try {
      return this.#row.withdrawn ? await this.#settleWithdrawn() : await this.#sequence();
    } catch (error) {
      if (error instanceof Halt) return error.next;
      throw error;
    }
  }

  /** An opted-out row stays hidden until a readback settles each unresolved send; any answer settles it, and then the row goes. */
  async #settleWithdrawn(): Promise<Next> {
    const { mirror, signal, store } = this.#drain;
    const sent = this.#row.updateSent;
    const reads = [this.#row.statusSent === null ? null : () => mirror.readProject(this.#ref, signal), sent === null ? null : () => mirror.findUpdate(sent.id, signal)];
    for (const read of reads) {
      const result = read === null ? null : await read();
      if (signal.aborted || result?.kind === "deferred") return "stop";
      if (result?.kind === "transient") return "next";
    }
    this.#checkpoint({ statusSent: null, updateSent: null });
    store.withdrawMirror(this.#row.itemId);
    return "next";
  }

  /** The version's status checked against the catalog, which is read at most once per interval and counted apart. */
  async #target(): Promise<Readonly<{ statusId: string }> | Next> {
    const { mirror, signal, store } = this.#drain;
    const catalog = await mirror.readStatuses(signal);
    if (signal.aborted) return "stop";
    const target = mirrorTarget(mirror.settings, this.#ref, this.#row.desired.state, catalog);
    if (target === null) {
      store.withdrawMirror(this.#row.itemId);
      return "next";
    }
    if (target.kind === "pending") return catalog.kind === "deferred" ? "stop" : "catalog";
    if (target.kind === "not-synchronized") return this.#finish("not-synchronized", target.reason);
    // The map changed since this version was staged; the next evaluation stages the new target.
    return target.statusId === this.#row.desired.targetStatusId ? target : "next";
  }

  async #sequence(): Promise<Next> {
    const { mirror, signal, store } = this.#drain;
    const row = this.#row;
    const target = await this.#target();
    if (typeof target === "string") return target;
    const { project } = await this.#read(() => mirror.readProject(this.#ref, signal));
    if (row.projectId !== null && project.id !== row.projectId) return this.#finish("failed", "project-changed");
    if (row.projectId === null && store.listMirrors().some((other) => other.itemId !== row.itemId && other.projectId === project.id)) {
      return this.#finish("failed", "duplicate-mirror-target");
    }
    // An older version's update is settled by its own lookup before this version sends anything.
    const older = row.updateSent !== null && row.updateSent.id !== row.clientId ? row.updateSent : null;
    if (older !== null) await this.#read(() => mirror.findUpdate(older.id, signal));
    let statusConfirmed = project.statusId === target.statusId;
    let updateConfirmed = row.updateConfirmed;
    let absent = false;
    if (!updateConfirmed) {
      const found = await this.#read(() => mirror.findUpdate(row.clientId, signal));
      absent = found.kind === "absent";
      updateConfirmed = this.#confirms(found, project.id);
      if (found.kind === "found" && !updateConfirmed) return this.#finish("failed", "update-mismatch");
    }
    this.#checkpoint({ projectId: project.id, statusConfirmed, updateConfirmed, statusSent: null, updateSent: null });
    if (statusConfirmed && updateConfirmed) return this.#finish("synced", null);
    if (!statusConfirmed) {
      this.#checkpoint({ statusSent: this.#marker(target.statusId) });
      await this.#write(() => mirror.setStatus(project.id, target.statusId, signal));
    }
    let health = project.health;
    if (!statusConfirmed || absent) {
      const reread = await this.#read(() => mirror.readProject(this.#ref, signal));
      statusConfirmed = reread.project.statusId === target.statusId;
      health = reread.project.health;
      this.#checkpoint({ statusConfirmed, statusSent: null });
    }
    if (absent) {
      this.#checkpoint({ updateSent: this.#marker(row.clientId) });
      await this.#write(() => mirror.createUpdate({ id: row.clientId, projectId: project.id, body: row.body, health }, signal));
      const found = await this.#read(() => mirror.findUpdate(row.clientId, signal));
      updateConfirmed = this.#confirms(found, project.id);
      this.#checkpoint({ updateConfirmed, updateSent: null });
    }
    return statusConfirmed && updateConfirmed ? this.#finish("synced", null) : this.#finish("failed", "not-confirmed");
  }

  #confirms(found: Readonly<{ kind: "found"; update: MirrorUpdate }> | Readonly<{ kind: "absent" }>, projectId: string): boolean {
    return found.kind === "found" && found.update.projectId === projectId && found.update.body === this.#row.body;
  }

  /** A read that failed in transit or with a server error is sent once more within the attempt's six sends. */
  async #read<Result extends Readonly<{ kind: string }>>(send: () => Promise<Result | MirrorFailure>): Promise<Exclude<Result, MirrorFailure>> {
    for (;;) {
      const result = await this.#spend(send);
      if (!isFailure(result)) return result as Exclude<Result, MirrorFailure>;
      if (result.kind !== "transient" || result.reason === "rate-limited" || this.#retried) throw this.#fail(result);
      this.#retried = true;
    }
  }

  /** An unresolved mutation is settled by the readback that follows it, never by sending it again. */
  async #write(send: () => Promise<MirrorWrite>): Promise<void> {
    const written = await this.#spend(send);
    if (written.kind !== "accepted" && written.kind !== "unresolved") throw this.#fail(written);
  }

  /** Past the attempt's sends, the row stays as it is for the next drain. */
  async #spend<Result>(send: () => Promise<Result>): Promise<Result> {
    if (this.#sends === ATTEMPT_SENDS) throw new Halt("next");
    this.#sends += 1;
    const result = await send();
    if (this.#drain.signal.aborted) throw new Halt("stop");
    return result;
  }

  /** A deferral or rate limit records nothing; any other failure is the attempt's outcome until the next interval. */
  #fail(failure: MirrorFailure): Halt {
    if (failure.kind === "deferred" || failure.reason === "rate-limited") return new Halt("stop");
    return new Halt(this.#finish("failed", failure.reason));
  }

  #finish(outcome: "synced" | "failed" | "not-synchronized", reason: string | null): Next {
    const confirmed: MirrorChange = outcome === "synced" ? { confirmedAt: this.#drain.now().toISOString(), confirmedTuple: this.#row.desired } : {};
    this.#checkpoint({ outcome, reason, attempts: this.#row.attempts + 1, attemptedAt: this.#startedAt, ...confirmed });
    return "next";
  }

  #marker(id: string): NonNullable<MirrorRow["statusSent"]> {
    return { version: this.#row.version, id, at: this.#drain.now().toISOString() };
  }

  /** A newer version or a withdrawal took the row, so this attempt stops; a busy store ends the drain. */
  #checkpoint(change: MirrorChange): void {
    const written = this.#drain.store.checkpointMirror(this.#row.itemId, this.#row.version, this.#row.step, change);
    if (written.kind !== "written") throw new Halt(written.kind === "busy" ? "stop" : "next");
    this.#row = written.row;
  }
}
