import { isResumeSessionId, isValidAgentName } from "@cairn/contract";
import type { AgentNotBack, AgentRestartsResult, RawAgentSnapshot, UplinkRefusalCode } from "@cairn/contract/fleet";
import type { ListedPane } from "@cairn/herdr-client";
import { shellCommandLine } from "@cairn/host-service/shell-command";

import type { AgentIdentityRecord, AgentIdentityStoreRead, IdentityDecision } from "./agent-identities.ts";
import { listedTuple } from "./agent-identity-binder.ts";
import { foregroundShellVerdict } from "./environment-probe.ts";
import { argvNamesSession } from "./launch-readback.ts";
import { LocalResumeRefusal, type LocalResume } from "./local-resume.ts";
import type { HerdrRestoreGate } from "./model-gateway/herdr-restore-gate.ts";
import { windowsShellState } from "./process-capture.ts";
import type { ProcessTableRead } from "./process-table.ts";

type RestartReason =
  | "restarting" | "waiting" | "no pane" | "folder gone" | "another folder" | "another session"
  | "held by two panes" | "no name or settings recorded" | "bypass not allowed" | "no login route"
  | "pinned profile" | "started but not seen" | "not supported yet" | "no saved conversation" | "start refused";

/** One agent that was running and is not back. */
export type RestartEntry = Readonly<{ cairnAgentId: string; paneId: string | undefined; reason: RestartReason }>;

export type RestartLists = Readonly<{ generation: number; panes: readonly ListedPane[]; agents: readonly RawAgentSnapshot[] }>;

export type RestartSweepOptions = Readonly<{
  gate: Pick<HerdrRestoreGate, "generationChanged" | "verify">;
  herdrSession: string;
  read(): Promise<AgentIdentityStoreRead>;
  /** Queues the decision behind the list's own writes; `idle` settles once it is on disk or dropped. */
  write(decision: IdentityDecision): void;
  idle(): Promise<void>;
  ready(): boolean;
  resume(target: LocalResume): Promise<unknown>;
  processInfo(paneId: string): Promise<unknown>;
  /** Read on Windows only; each read starts a process. */
  processTable(): Promise<ProcessTableRead>;
  /** Throws where this conversation may only be resumed by its pinned profile's own launch. */
  checkProfile(sessionId: string): Promise<void>;
  folderExists(path: string): Promise<boolean>;
  allowBypass: boolean;
  platform: NodeJS.Platform;
  now(): number;
  wallClock(): Date;
  log(message: string, error?: unknown): void;
}>;

const STARTS_AT_ONCE = 4;
const FIRST_PAUSE_MS = 2_000;
const LONGEST_PAUSE_MS = 60_000;
/** A failing Herdr config check is a new process each time it is asked. */
const GATE_RETRY_MS = 10_000;

/** Refusals that pass by themselves: Herdr slow or busy, the host or gateway not up, a moved fence or pane. */
const PASSING_REFUSALS: ReadonlySet<UplinkRefusalCode> = new Set([
  "busy", "not-connected", "stale-fence", "stale-daemon-generation", "stale-leg", "budget-expired", "cancelled",
  "transport-failed", "daemon-refused", "gateway-unreachable", "source-held", "not-authorized", "internal",
]);
const FINAL_REASONS: ReadonlyMap<UplinkRefusalCode, RestartReason> = new Map([
  ["bypass-not-allowed", "bypass not allowed"],
  ["profile-unverified", "pinned profile"],
  ["claude-signed-out", "no login route"],
  ["claude-never-opened", "no login route"],
  ["session-not-found", "no saved conversation"],
  ["session-live", "another session"],
]);

/** What this connection of Herdr has done about one record, in the terminal it was done in. */
type Attempt = Readonly<{ terminalId: string }> & (
  | Readonly<{ phase: "starting" | "started" | "back" }>
  | Readonly<{ phase: "refused"; reason: RestartReason }>
  | Readonly<{ phase: "paused"; until: number }>
);

type Assessment =
  | Readonly<{ kind: "reason"; reason: RestartReason; paneId: string | undefined }>
  | Readonly<{ kind: "candidate"; pane: ListedPane }>;

/**
 * Brings back, once, the agents a Herdr restart ended. It runs only off complete lists, and its
 * one durable fact is the mark's `tried` terminal.
 */
export class RestartSweep {
  private readonly options: RestartSweepOptions;
  private lists: RestartLists | undefined;
  private gateGeneration: number | undefined;
  private gateRefusal: string | undefined;
  private gateAskAfter = 0;
  private epoch = 0;
  private running: Promise<void> | undefined;
  private again = false;
  private inFlight = 0;
  private readonly attempts = new Map<string, Attempt>();
  private readonly pauses = new Map<string, number>();
  private readonly current = new Map<string, RestartEntry>();
  private readonly starts = new Set<Promise<void>>();
  private readonly logged = new Set<string>();
  private readonly refusedIds = new Set<string>();
  private readonly listedTerminals = new Set<string>();
  /** Missing agents no reason can be worked out for while Herdr's restore check refuses. */
  private unassessed: readonly RestartEntry[] = [];
  /** True once a list from this connection was worked through, so an empty result means none. */
  private worked = false;
  private firstSeen: Readonly<{ generation: number; at: string }> | undefined;

  public constructor(options: RestartSweepOptions) {
    this.options = options;
  }

  public entries(): readonly RestartEntry[] {
    return [...this.current.values()];
  }

  /** The list as `cairn lane not-back` shows it, after dropping the dismissed entry. */
  public async answer(dismiss?: string): Promise<AgentRestartsResult> {
    if (!this.worked) return { state: "waiting" };
    if (dismiss !== undefined) await this.dismiss(dismiss);
    const store = await this.readWritten();
    if (store.kind !== "ok") throw new Error(`restart sweep: agents unread: ${store.reason}`);
    const { lists, firstSeen } = this;
    // The connection can change during the read.
    if (!this.worked || lists === undefined || firstSeen === undefined) return { state: "waiting" };
    const entries = this.notBack().flatMap((entry): AgentNotBack[] => {
      const record = store.records.find((candidate) => candidate.cairnAgentId === entry.cairnAgentId);
      if (record?.attached === undefined) return [];
      const pane = lists.panes.find((candidate) => candidate.paneId === entry.paneId);
      const command = pane === undefined ? undefined : resumeCommand(record, pane, this.options.platform);
      return [{
        cairnAgentId: entry.cairnAgentId, ...(record.lastName === undefined ? {} : { name: record.lastName }),
        kind: record.agentKind, ...(entry.paneId === undefined ? {} : { paneId: entry.paneId }), reason: entry.reason,
        working: record.attached.working === true, ...(command === undefined ? {} : { command }),
      }];
    });
    return { state: "listed", since: firstSeen.at, entries };
  }

  private notBack(): readonly RestartEntry[] {
    return [...this.current.values(), ...this.unassessed.filter((entry) => !this.current.has(entry.cairnAgentId))];
  }

  /** Removes a listed agent's mark; one that is back keeps it. Throws unless the store reads back without it. */
  private async dismiss(cairnAgentId: string): Promise<void> {
    await this.idle();
    if (!this.notBack().some((entry) => entry.cairnAgentId === cairnAgentId)) return;
    const marked = async () => {
      const store = await this.readWritten();
      if (store.kind !== "ok") throw new Error(`restart sweep: agents unread: ${store.reason}`);
      return store.records.find((record) => record.cairnAgentId === cairnAgentId && record.attached !== undefined);
    };
    const record = await marked();
    if (record === undefined) return;
    const lists = this.lists;
    const bound = lists?.panes.find((candidate) => candidate.terminalId === record.lastBoundTerminalId);
    // A person may have resumed it since the last pass.
    if (lists !== undefined && bound !== undefined && await this.isBack(record, bound, lists)) return;
    this.options.write(() => [{ cairnAgentId, attached: null }]);
    if (await marked() !== undefined) throw new Error("restart sweep: the dismissal could not be recorded");
    this.current.delete(cairnAgentId);
    this.attempts.delete(cairnAgentId);
    this.unassessed = this.unassessed.filter((entry) => entry.cairnAgentId !== cairnAgentId);
  }

  /** A new connection to Herdr, or none: nothing decided before it still holds. */
  public reset(): void {
    this.epoch += 1;
    this.lists = undefined;
    this.attempts.clear();
    this.pauses.clear();
    this.current.clear();
    this.logged.clear();
    this.refusedIds.clear();
    this.listedTerminals.clear();
    this.unassessed = [];
    this.worked = false;
    this.gateAskAfter = 0;
  }

  public stop(): void {
    this.reset();
  }

  public listed(lists: RestartLists): void {
    if (this.lists !== undefined && this.lists.generation !== lists.generation) this.reset();
    this.lists = lists;
    // Kept through a reset, which a lost host link also causes without Herdr having restarted.
    if (this.firstSeen?.generation !== lists.generation) {
      this.firstSeen = { generation: lists.generation, at: this.options.wallClock().toISOString() };
    }
    for (const pane of lists.panes) this.listedTerminals.add(pane.terminalId);
    this.run();
  }

  /** Settles once no list is being worked through; a start in flight is not waited for. */
  public async idle(): Promise<void> {
    while (this.running !== undefined) await this.running;
  }

  /** Settles once the starts now in flight have answered and what followed them is done. */
  public async settled(): Promise<void> {
    await this.idle();
    await Promise.all(this.starts);
    await this.idle();
  }

  private run(): void {
    this.again = true;
    this.running ??= this.drain().finally(() => {
      this.running = undefined;
      // A list that arrived after the loop's last check, and before this, still has to run.
      if (this.again) this.run();
    });
  }

  private async drain(): Promise<void> {
    while (this.again) {
      this.again = false;
      try { await this.pass(); }
      catch (error) { this.options.log("restart sweep failed on a list", error); }
    }
  }

  private async pass(): Promise<void> {
    const lists = this.lists;
    const epoch = this.epoch;
    if (lists === undefined) return;
    let store = await this.readWritten();
    if (store.kind !== "ok" || epoch !== this.epoch) return;
    const missing = (record: AgentIdentityRecord) =>
      record.herdrSession === this.options.herdrSession && this.isMissing(record, lists);
    // Asking the gate runs Herdr's config check in a new process, so only a missing agent asks.
    if (store.records.some(missing)) {
      if (!await this.restoreOff(lists.generation)) {
        if (epoch !== this.epoch) return;
        this.unassessed = store.records.filter((record) => missing(record)
          && !lists.panes.some((pane) => pane.terminalId === record.lastBoundTerminalId))
          .map((record) => ({ cairnAgentId: record.cairnAgentId, reason: "waiting",
            paneId: lists.panes.find((pane) => pane.paneId === record.lastBoundPaneId)?.paneId }));
        this.worked = true;
        return;
      }
      // The check takes long enough for the records to have moved.
      store = await this.readWritten();
      if (store.kind !== "ok" || epoch !== this.epoch) return;
    }
    const seen = new Set<string>();
    for (const record of store.records) {
      if (!missing(record)) continue;
      const entry = await this.consider(record, store.records, lists, epoch);
      if (epoch !== this.epoch) return;
      if (entry === undefined) continue;
      seen.add(record.cairnAgentId);
      this.report(entry);
    }
    for (const cairnAgentId of this.current.keys()) if (!seen.has(cairnAgentId)) this.current.delete(cairnAgentId);
    this.unassessed = [];
    this.worked = true;
  }

  private async readWritten(): Promise<AgentIdentityStoreRead> {
    await this.options.idle();
    return await this.options.read();
  }

  /** The gate forgets its answer when told of a generation, so it is told of each one only once. */
  private async restoreOff(generation: number): Promise<boolean> {
    if (this.gateGeneration !== generation) {
      this.gateGeneration = generation;
      this.gateAskAfter = 0;
      this.options.gate.generationChanged(generation);
    }
    if (this.options.now() < this.gateAskAfter) return false;
    const refusal = await this.options.gate.verify();
    if (refusal !== undefined) {
      this.gateAskAfter = this.options.now() + GATE_RETRY_MS;
      if (refusal !== this.gateRefusal) this.options.log(`restart sweep: nothing restarts: ${refusal}`);
    }
    this.gateRefusal = refusal;
    return refusal === undefined;
  }

  /** Marked, and its terminal is gone, or it was reported missing and nothing has proved it back. */
  private isMissing(record: AgentIdentityRecord, lists: RestartLists): boolean {
    if (record.attached === undefined || record.lastBoundTerminalId === undefined) return false;
    const attempt = this.attempts.get(record.cairnAgentId);
    const phase = attempt?.phase;
    const gone = (terminalId: string) => !lists.panes.some((pane) => pane.terminalId === terminalId);
    // A terminal this connection listed and no longer lists was closed, which a Herdr restart did not do.
    const started = phase === "starting" || phase === "started" || phase === "back";
    if (started && gone(attempt!.terminalId)) return false;
    if (this.listedTerminals.has(record.lastBoundTerminalId) && gone(record.lastBoundTerminalId)) return false;
    return phase === "starting" || phase === "started" || this.current.has(record.cairnAgentId) || gone(record.lastBoundTerminalId);
  }

  private report(entry: RestartEntry): void {
    const before = this.current.get(entry.cairnAgentId);
    this.current.set(entry.cairnAgentId, entry);
    if (before?.reason !== entry.reason) {
      this.options.log(`restart sweep: pane ${entry.paneId ?? "none"}: ${entry.reason}`);
    }
  }

  private async consider(record: AgentIdentityRecord, records: readonly AgentIdentityRecord[],
    lists: RestartLists, epoch: number): Promise<RestartEntry | undefined> {
    const { cairnAgentId } = record;
    const entry = (reason: RestartReason, paneId: string | undefined): RestartEntry => ({ cairnAgentId, paneId, reason });
    let attempt = this.attempts.get(cairnAgentId);
    const pane = lists.panes.find((candidate) => attempt === undefined
      ? candidate.paneId === record.lastBoundPaneId : candidate.terminalId === attempt.terminalId);
    if (attempt !== undefined && pane === undefined) {
      this.attempts.delete(cairnAgentId);
      attempt = undefined;
      return await this.consider(record, records, lists, epoch);
    }
    if (attempt?.phase === "back") return undefined;
    if (attempt?.phase === "starting") return entry("restarting", pane?.paneId);
    // A refused one is looked at too: a person may have resumed it by hand.
    if ((attempt?.phase === "started" || attempt?.phase === "refused") && pane !== undefined) {
      const back = await this.isBack(record, pane, lists);
      if (epoch !== this.epoch) return undefined;
      if (!back) return entry(attempt.phase === "refused" ? attempt.reason : "started but not seen", pane.paneId);
      this.attempts.set(cairnAgentId, { terminalId: pane.terminalId, phase: "back" });
      return undefined;
    }
    // The list can put the old session on an agent that never resumed it, which the binder then follows.
    const bound = lists.panes.find((candidate) => candidate.terminalId === record.lastBoundTerminalId);
    if (bound !== undefined) {
      const back = await this.isBack(record, bound, lists);
      if (epoch !== this.epoch || back) return undefined;
      const occupied = lists.agents.some((agent) => agent.terminal_id === bound.terminalId);
      return entry(occupied ? "another session" : this.current.get(cairnAgentId)!.reason, bound.paneId);
    }
    const assessed = await this.assess(record, records, lists);
    if (epoch !== this.epoch) return undefined;
    if (assessed.kind === "reason") return entry(assessed.reason, assessed.paneId);
    return await this.startWhenEmpty(record, assessed.pane, attempt, epoch);
  }

  /** The last conditions, with the process read behind the ones that cost nothing. */
  private async startWhenEmpty(record: AgentIdentityRecord, pane: ListedPane, attempt: Attempt | undefined,
    epoch: number): Promise<RestartEntry | undefined> {
    const { cairnAgentId } = record;
    const { paneId, terminalId } = pane;
    const entry = (reason: RestartReason): RestartEntry => ({ cairnAgentId, paneId, reason });
    const paused = attempt?.phase === "paused" && this.options.now() < attempt.until;
    if (paused || !this.options.ready() || this.inFlight >= STARTS_AT_ONCE) return entry("waiting");
    const shell = await this.shellState(paneId);
    // A new connection during any read above: these lists no longer describe anything.
    if (epoch !== this.epoch) return undefined;
    if (shell !== "empty") {
      if (shell === "not proved empty") this.attempts.set(cairnAgentId, this.pause(cairnAgentId, terminalId));
      return entry("waiting");
    }
    this.attempts.set(cairnAgentId, { terminalId, phase: "starting" });
    this.inFlight += 1;
    const started: Promise<void> = this.start(record, pane)
      .catch((error: unknown) => this.options.log("restart sweep: start failed", error))
      .finally(() => {
        this.inFlight -= 1;
        this.starts.delete(started);
        this.run();
      });
    this.starts.add(started);
    return entry("restarting");
  }

  /** An entry left from before the restart can list the session, so the process has to name it too. */
  private async isBack(record: AgentIdentityRecord, pane: ListedPane, lists: RestartLists): Promise<boolean> {
    if (!lists.agents.some((agent) => agent.terminal_id === pane.terminalId)) return false;
    try {
      return argvNamesSession(resumableKind(record.agentKind) ?? "claude", await this.options.processInfo(pane.paneId), record.tuple.value);
    } catch (error) {
      this.logOnce(`restart sweep: pane ${pane.paneId}: processes unread`, error);
      return false;
    }
  }

  /** A list arrives every few seconds; one cause is printed once per connection. */
  private logOnce(message: string, error: unknown): void {
    if (this.logged.has(message)) return;
    this.logged.add(message);
    this.options.log(message, error);
  }

  private async assess(record: AgentIdentityRecord, records: readonly AgentIdentityRecord[],
    lists: RestartLists): Promise<Assessment> {
    const pane = lists.panes.find((candidate) => candidate.paneId === record.lastBoundPaneId);
    const reason = (value: RestartReason): Assessment => ({ kind: "reason", reason: value, paneId: pane?.paneId });
    if (pane === undefined) return reason("no pane");
    if (record.agentKind !== "claude") return reason("not supported yet");
    const held = heldElsewhere(record, records, pane, lists);
    if (held !== undefined) return reason(held);
    // The record's own launch terminal means someone started it here; a refused start puts the old one back.
    if (record.attached?.tried === pane.terminalId || record.launchTerminalId === pane.terminalId) return reason("started but not seen");
    if (!await this.options.folderExists(record.attached!.cwd)) return reason("folder gone");
    // A pane fact that did not read is left out of the list, which says nothing either way.
    if (pane.cwd === undefined) return reason("waiting");
    if (pane.cwd !== record.attached!.cwd) return reason("another folder");
    if (record.lastName === undefined || !isValidAgentName(record.lastName) || record.launchSettings === undefined) {
      return reason("no name or settings recorded");
    }
    if (record.launchSettings.permissionMode === "bypass" && !this.options.allowBypass) return reason("bypass not allowed");
    try { await this.options.checkProfile(record.tuple.value); }
    catch (error) {
      this.logOnce(`restart sweep: pane ${pane.paneId}: pinned Claude profile`, error);
      return reason("pinned profile");
    }
    return { kind: "candidate", pane };
  }

  /** "not proved empty" is a pane the process table did not show empty, so it is not read again until a pause ends. */
  private async shellState(paneId: string): Promise<"empty" | "not empty" | "not proved empty"> {
    try {
      const info = await this.options.processInfo(paneId);
      if (this.options.platform !== "win32") return foregroundShellVerdict(info) === "qualified" ? "empty" : "not empty";
      const shell = loneShellPid(info);
      if (shell === undefined) return "not empty";
      return windowsShellState(await this.options.processTable(), shell).kind === "idle" ? "empty" : "not proved empty";
    } catch (error) {
      this.logOnce(`restart sweep: pane ${paneId}: processes unread`, error);
      return "not empty";
    }
  }

  private async start(record: AgentIdentityRecord, pane: ListedPane): Promise<void> {
    const { cairnAgentId } = record;
    const { terminalId, paneId } = pane;
    const epoch = this.epoch;
    let next: Attempt | undefined;
    try {
      if (!await this.markTried(cairnAgentId, terminalId)) {
        this.options.log(`restart sweep: pane ${paneId}: the attempt could not be recorded`);
        next = this.pause(cairnAgentId, terminalId);
      } else {
        // Nothing is typed after a changed connection, and the terminal may live on, so the mark is taken back.
        if (epoch !== this.epoch) {
          await this.markTried(cairnAgentId, undefined, terminalId);
          return;
        }
        await this.options.resume({ type: "session.resume", kind: "claude", name: record.lastName!, paneId, terminalId,
          cwd: record.attached!.cwd, sessionId: record.tuple.value });
        next = { terminalId, phase: "started" };
      }
    } catch (error) {
      next = await this.refused(cairnAgentId, terminalId, error);
    }
    if (epoch === this.epoch && next !== undefined) this.attempts.set(cairnAgentId, next);
  }

  private async refused(cairnAgentId: string, terminalId: string, error: unknown): Promise<Attempt> {
    // One agent's refusals are logged once per connection, however often it is tried.
    if (!this.refusedIds.has(cairnAgentId)) this.options.log("restart sweep: start not confirmed", error);
    this.refusedIds.add(cairnAgentId);
    // Anything that may have reached the pane is looked at, never started again.
    if (!(error instanceof LocalResumeRefusal) || !error.unwritten) return { terminalId, phase: "started" };
    if (error.routeMissing || !PASSING_REFUSALS.has(error.code)) {
      const reason = error.routeMissing ? "no login route" : FINAL_REASONS.get(error.code) ?? "start refused";
      return { terminalId, phase: "refused", reason };
    }
    await this.markTried(cairnAgentId, undefined, terminalId);
    return this.pause(cairnAgentId, terminalId);
  }

  private pause(cairnAgentId: string, terminalId: string): Attempt {
    const pause = Math.min((this.pauses.get(cairnAgentId) ?? FIRST_PAUSE_MS / 2) * 2, LONGEST_PAUSE_MS);
    this.pauses.set(cairnAgentId, pause);
    return { terminalId, phase: "paused", until: this.options.now() + pause };
  }

  /** True only once the store reads back what was asked for. */
  private async markTried(cairnAgentId: string, tried: string | undefined, only?: string): Promise<boolean> {
    this.options.write((records) => {
      const attached = records.find((record) => record.cairnAgentId === cairnAgentId)?.attached;
      if (attached === undefined) return [];
      const { tried: before, ...mark } = attached;
      return before === tried || (only !== undefined && before !== only) ? [] : [{ cairnAgentId, attached: tried === undefined ? mark : { ...mark, tried } }];
    });
    await this.options.idle();
    const store = await this.options.read();
    const record = store.kind === "ok" ? store.records.find((candidate) => candidate.cairnAgentId === cairnAgentId) : undefined;
    return record?.attached !== undefined && record.attached.tried === tried;
  }
}

function resumableKind(agentKind: string): "claude" | "codex" | "gemini" | undefined {
  return agentKind === "claude" || agentKind === "codex" || agentKind === "gemini" ? agentKind : undefined;
}

/** The one owner of the by-hand resume line; absent where `cairn lane resume` would have to be given a guess. */
function resumeCommand(record: AgentIdentityRecord, pane: ListedPane, platform: NodeJS.Platform): string | undefined {
  const kind = resumableKind(record.agentKind);
  const { lastName, attached, tuple } = record;
  if (kind === undefined || attached === undefined || lastName === undefined || !isValidAgentName(lastName)
    || !isResumeSessionId(tuple.value)) return undefined;
  return shellCommandLine(platform, ["cairn", "lane", "resume", lastName, "--kind", kind, "--pane", pane.paneId,
    "--terminal", pane.terminalId, "--cwd", attached.cwd, "--session", tuple.value]);
}

/** The Windows shell's pid, while it alone is in front. */
function loneShellPid(info: unknown): number | undefined {
  const { shell_pid: shell, foreground_processes: front } = (info ?? {}) as { shell_pid?: unknown; foreground_processes?: unknown };
  return typeof shell === "number" && Array.isArray(front) && front.length === 1 && (front[0] as { pid?: unknown } | null)?.pid === shell
    ? shell : undefined;
}

/** Why another pane, agent or record stands between this record and its own pane. */
function heldElsewhere(record: AgentIdentityRecord, records: readonly AgentIdentityRecord[], pane: ListedPane,
  lists: RestartLists): RestartReason | undefined {
  const { value, source, agent, kind } = record.tuple;
  const same = (session: ListedPane["session"]) => session?.value === value && session.source === source
    && session.agent === agent && session.kind === kind;
  const others = records.filter((other) => other.cairnAgentId !== record.cairnAgentId);
  if (others.some((other) => other.attached !== undefined && other.lastBoundPaneId === pane.paneId)
    || lists.panes.some((other) => other.paneId !== pane.paneId && same(other.session))
    || lists.agents.some((other) => other.pane_id !== pane.paneId && same(listedTuple(other)))) {
    return "held by two panes";
  }
  if (pane.agent !== undefined || lists.agents.some((other) => other.pane_id === pane.paneId)
    || (pane.session !== undefined && !same(pane.session)) || record.attached?.otherSession === true
    || others.some((other) => other.lastBoundTerminalId === pane.terminalId || other.launchTerminalId === pane.terminalId)) {
    return "another session";
  }
  return undefined;
}
