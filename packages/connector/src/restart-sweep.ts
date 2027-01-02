import { holdsHarnessRestart, shownSwitch, switchInEffect } from "./agent-identities.ts";
import { TERMINAL_NOT_RESET } from "./shell-prompt.ts";
import { REFUSALS_BEFORE_STOPPING } from "./restart-sweep-switch.ts";
import type { MuseConversationProcess } from "./muse-sessions.ts";
import type { MissingCancel } from "./agent-switch-action.ts";
import { isDeepStrictEqual } from "node:util";

import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { isGrokAccount, isResumeSessionId, isValidAgentName, RESTARTING_REASON, supportedAgentKindFor, SWITCH_OPEN_REASON, WAITING_REASON } from "@cairn/contract";
import type { AgentNotBack, AgentRestartsResult, UplinkRefusalCode, RawAgentSnapshot } from "@cairn/contract/fleet";
import { AGENT_SWITCH_REFUSALS } from "@cairn/contract/fleet";
import type { ListedPane } from "@cairn/herdr-client";
import { shellCommandLine, type RunLock } from "@cairn/host-service";

import type { AgentIdentityRecord, AgentIdentityStoreRead, CancelSwitchOutcome, IdentityDecision, SavedSwitch } from "./agent-identities.ts";
import { listedTuple } from "./agent-identity-binder.ts";
import { foregroundShellVerdict } from "./environment-probe.ts";
import type { HerdrRun, MissingAgent, RestartReason } from "./herdr-run.ts";
import { argvNamesSession, harnessArgv } from "./launch-readback.ts";
import { LocalResumeRefusal, type LocalResume, withoutClosingSeparator } from "./local-resume.ts";
import type { HerdrRestoreGate } from "./model-gateway/herdr-restore-gate.ts";
import { windowsShellState } from "./process-capture.ts";
import { museRefusalVerdict } from "./muse-restart.ts";
import { geminiElsewhereOnWindows, geminiRefusalVerdict } from "./gemini-restart.ts";
import { SwitchStarts, type RestartLists, type SwitchStartOptions } from "./restart-sweep-switch.ts";
import type { ProcessLine } from "./windows-command-lines.ts";
import type { ProcessTableRead } from "./process-table.ts";

/** One agent that was running and is not back. */
export type RestartEntry = Readonly<{ cairnAgentId: string; paneId: string | undefined; reason: RestartReason }>;

export type { RestartLists };

export type RestartSweepOptions = Readonly<{
  /** Absent where this machine restarts nothing after Herdr: then only saved switches are started. */
  gate?: Pick<HerdrRestoreGate, "generationChanged" | "verify" | "detail"> | undefined;
  switches?: SwitchStartOptions;
  /** While true, a saved switch that needs a gateway is not tried. */
  gatewaysMoving?: (() => boolean) | undefined;
  /** The lock an install takes before it stops Herdr; undefined while one holds it. */
  takeUpgradeLock(): Promise<RunLock | undefined>;
  herdrSession: string;
  read(): Promise<AgentIdentityStoreRead>;
  /** Queues the decision behind the list's own writes; `idle` settles once it is on disk or dropped. */
  write(decision: IdentityDecision): void;
  idle(): Promise<void>;
  /** Closes the switch of a dismissed agent and removes its mark, in one write of its own. */
  closeSwitch(switchId: string, assertWanted: () => void, keepClosed: boolean): Promise<CancelSwitchOutcome>;
  ready(): boolean;
  resume(target: LocalResume): Promise<unknown>;
  processInfo(paneId: string): Promise<unknown>;
  /** The Claude session of each live process whose session file checks out, by process ID. */
  claudeSessions(): Promise<ReadonlyMap<number, string>>;
  /** The sessions any live Claude on this machine is on; undefined where that cannot be read. */
  liveClaudeSessions(): Promise<ReadonlySet<string> | undefined>;
  geminiBack(pane: Readonly<{ paneId: string; terminalId: string }>, info: unknown, sessionId: string): Promise<boolean>;
  /** Whether anyone holds the conversation's lock; undefined where it cannot be told. */
  geminiHeld(sessionId: string): Promise<boolean | undefined>;
  muse?: Readonly<{
    backProcess(info: unknown): Promise<MuseConversationProcess | false | undefined>;
    held(sessionId: string): Promise<boolean | undefined>;
  }>;
  /** Herdr's agents as they are now, for the reading right before a line is typed. */
  listAgents(): Promise<readonly RawAgentSnapshot[]>;
  /** The Windows command-line screen for agy processes outside the session sync. */
  agyProcesses(): Promise<readonly ProcessLine[] | undefined>;
  /** Every process's command line; undefined where that cannot be read. */
  commandLines(): Promise<readonly string[] | undefined>;
  /** Read on Windows only; each read starts a process. */
  processTable(): Promise<ProcessTableRead>;
  /** Throws where this conversation may only be resumed by its pinned profile's own launch. */
  checkProfile(sessionId: string): Promise<void>;
  folderExists(path: string): Promise<boolean>;
  allowBypass: boolean;
  platform: NodeJS.Platform;
  procRoot?: string | undefined;
  now(): number;
  run: HerdrRun;
  log(message: string, error?: unknown): void;
}>;

const STARTS_AT_ONCE = 4;
const FIRST_PAUSE_MS = 2_000;
const LONGEST_PAUSE_MS = 60_000;
/** A failing Herdr config check is a new process each time it is asked. */
const GATE_RETRY_MS = 10_000;
/** The page's words for a saved switch's "Prompt not proved", which apps/web switchWords owns. */
const NOT_READY = "terminal not ready, start it in a new pane";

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
  ["session-not-found", "no saved conversation for its folder"],
  ["session-live", "another session"],
  ["codex-version-mismatch", "another Codex version"],
  ["codex-signed-out", "no login route"],
]);

/** The reasons for which `cairn lane resume` is not refused by the checks behind them. */
const BY_HAND: ReadonlySet<RestartReason> = new Set([
  "not supported yet", "started but not seen", "no name or settings recorded", "waiting for you",
]);

/** What this connection of Herdr has done about one record, in the terminal it was done in. */
type Attempt = Readonly<{ terminalId: string }> & (
  | Readonly<{ phase: "starting" | "started" }>
  | Readonly<{ phase: "refused"; reason: RestartReason }>
  | Readonly<{ phase: "paused"; until: number; reason?: RestartReason | undefined }>
);

type Assessment =
  | Readonly<{ kind: "reason"; reason: RestartReason; paneId: string | undefined }>
  /** `folder` is where the agent is to be started; `shut` are the better ones that cannot be entered. */
  | Readonly<{ kind: "candidate"; pane: ListedPane; folder: string; shut: readonly string[] }>;

class UnrecordedDismissal extends Error {}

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
  /** Starts that ask at once share one read. */
  private agyRead: Promise<readonly ProcessLine[] | undefined> | undefined;
  /** Held while any start runs. */
  private upgradeLock: RunLock | undefined;
  /** What the list was worked out from when the host link dropped, while Herdr stays the same. */
  private kept: RestartLists | undefined;
  private readonly attempts = new Map<string, Attempt>();
  private readonly pauses = new Map<string, number>();
  private readonly resets = new Map<string, number>();
  private readonly starts = new Map<Promise<void>, string>();
  private readonly logged = new Set<string>();
  private readonly refusedIds = new Set<string>();
  private readonly switchStarts: SwitchStarts | undefined;
  /** True once a list from this connection was worked through, so an empty result means none. */
  private worked = false;

  public constructor(options: RestartSweepOptions) {
    this.options = options;
    this.switchStarts = options.switches === undefined ? undefined : this.createSwitchStarts(options.switches);
  }

  public entries(lists: RestartLists | undefined = this.lists): readonly RestartEntry[] {
    const { run } = this.options;
    return [...run.missing ?? []].flatMap(([cairnAgentId, { reason }]) =>
      reason === undefined ? [] : [{ cairnAgentId, paneId: run.pane(cairnAgentId, lists?.panes ?? [])?.paneId, reason }]);
  }

  /** The list as `cairn lane not-back` shows it, after dropping the dismissed entry. */
  public async answer(dismiss?: string, assertWanted: () => void = () => undefined): Promise<AgentRestartsResult> {
    const refused = dismiss === undefined ? undefined : await this.dismiss(dismiss, assertWanted);
    const words = refused === undefined ? {} : { refused };
    if (!this.worked) return { state: this.options.gate === undefined ? "off" : "waiting", ...words };
    const records = await this.records();
    const { lists } = this;
    // The connection can change during the read.
    if (!this.worked || lists === undefined) return { state: this.options.gate === undefined ? "off" : "waiting", ...words };
    return { ...this.listOf(records, lists), ...words };
  }

  /** `answer` for this machine's own caller, which also gets the last list after the host link dropped. */
  public async lastAnswer(): Promise<AgentRestartsResult> {
    const { kept, gateRefusal } = this;
    if (this.worked || kept === undefined) {
      const result = await this.answer();
      // A waiting installer must tell a refusing gate from a pass that has not got there yet.
      return gateRefusal === undefined ? result : { ...result, refused: `${gateRefusal} (${this.options.gate?.detail ?? ""})` };
    }
    return this.listOf(await this.records(), kept);
  }

  /** A machine that restarts nothing still answers "off", with the rows of its open switches. */
  private listOf(records: readonly AgentIdentityRecord[], lists: RestartLists): AgentRestartsResult {
    const entries = this.entries(lists).flatMap(({ cairnAgentId, paneId, reason }): AgentNotBack[] => {
      const record = records.find((candidate) => candidate.cairnAgentId === cairnAgentId);
      if (record === undefined) return [];
      const command = resumeCommand(record, records, reason, this.options.run, lists, this.options.platform, this.options.muse !== undefined);
      return [{
        cairnAgentId, ...(record.lastName === undefined ? {} : { name: record.lastName }),
        kind: record.agentKind, ...(paneId === undefined ? {} : { paneId }), reason,
        working: record.attached?.working === true, ...(command === undefined ? {} : { command }),
        ...(record.switch === undefined ? {} : { switch: shownSwitch(record.switch) }),
      }];
    });
    // An open switch has its row from itself, whatever became of its agent or its pane.
    const rows = records.flatMap((record): AgentNotBack[] => {
      const saved = record.switch;
      if (saved === undefined || (saved.state === "closed" && saved.reason !== "other-model") || entries.some((entry) => entry.cairnAgentId === record.cairnAgentId)) return [];
      const pane = this.switchHome(record, saved, lists)?.pane;
      return [{ cairnAgentId: record.cairnAgentId, ...(record.lastName === undefined ? {} : { name: record.lastName }), kind: record.agentKind,
        ...(pane === undefined ? {} : { paneId: pane.paneId }), reason: SWITCH_OPEN_REASON, working: false, switch: shownSwitch(saved) }];
    });
    const { since } = this.options.run;
    if (this.options.gate !== undefined) return { state: "listed", since, entries: [...entries, ...rows] };
    return rows.length === 0 ? { state: "off" } : { state: "off", since, entries: rows };
  }

  private async records(): Promise<readonly AgentIdentityRecord[]> {
    const store = await this.readWritten();
    if (store.kind !== "ok") throw new Error(`restart sweep: agents unread: ${store.reason}`);
    return store.records;
  }

  /**
   * Removes a listed agent's mark, or returns why it did not. Throws unless the store reads back
   * without it; `assertWanted` throws once the caller has been told that the action failed.
   */
  private async dismiss(cairnAgentId: string, assertWanted: () => void,
    onClosed: (saved: SavedSwitch) => void = () => undefined, keepClosed = false): Promise<string | undefined> {
    await this.idle();
    const off = this.options.gate === undefined ? "this machine restarts nothing" : undefined;
    if (!this.worked) return off ?? "still waiting for Herdr";
    const { run } = this.options;
    const record = (await this.records()).find((candidate) => candidate.cairnAgentId === cairnAgentId);
    // A missing agent's process is gone, written or not.
    if (run.missing?.has(cairnAgentId) === true && record?.switch?.state === "waiting") return "The switch is still running";
    if (record !== undefined && run.missing?.has(cairnAgentId) !== true && record.switch !== undefined) {
      return await this.close(record.switch.id, assertWanted, onClosed, keepClosed);
    }
    if (run.missing?.has(cairnAgentId) !== true || record === undefined) return off ?? "not in the list";
    const lists = this.lists;
    // A person may have resumed it since the last pass.
    const back = lists === undefined ? undefined : await this.isBack(record, lists, () => this.options.claudeSessions());
    if (back !== undefined) {
      this.back(cairnAgentId, back);
      return "the agent is back";
    }
    assertWanted();
    if (!this.worked || lists === undefined) return "still waiting for Herdr";
    if ([...this.starts.values()].includes(cairnAgentId)) return "the agent is restarting";
    if (record.switch !== undefined && switchInEffect(record.switch)) return "The switch is still running";
    run.dismissed.set(cairnAgentId, new Set(lists.agents.filter((agent) => listedTuple(agent)?.value === record.tuple.value)
      .map((agent) => agent.terminal_id)));
    let dismissed = false;
    try {
      const refused = record.switch === undefined ? await this.unmark(record, assertWanted)
        : await this.close(record.switch.id, assertWanted, onClosed, keepClosed);
      if (refused !== undefined) return refused;
      dismissed = true;
    } finally {
      // Thrown or refused, nothing was dismissed.
      if (!dismissed) run.dismissed.delete(cairnAgentId);
    }
    run.forget(cairnAgentId);
    this.attempts.delete(cairnAgentId);
    return undefined;
  }

  private async close(switchId: string, assertWanted: () => void,
    onClosed: (saved: SavedSwitch) => void, keepClosed: boolean): Promise<string | undefined> {
    let outcome: CancelSwitchOutcome;
    try { outcome = await this.options.closeSwitch(switchId, assertWanted, keepClosed); }
    catch (error) {
      // The caller's own error where it stopped waiting.
      assertWanted();
      throw new UnrecordedDismissal("restart sweep: the dismissal could not be recorded", { cause: error });
    }
    if (outcome.kind === "store-unreadable") throw new UnrecordedDismissal("restart sweep: the dismissal could not be recorded");
    if (outcome.kind === "in-effect") return "The switch is still running";
    if (outcome.kind === "not-found") return "the agent changed";
    // Nothing was dismissed, so the plain close answers for it.
    if (outcome.kind === "kept") return "not in the list";
    onClosed(outcome.switch);
    return undefined;
  }

  private async unmark(record: AgentIdentityRecord, assertWanted: () => void): Promise<string | undefined> {
    const { cairnAgentId } = record;
    let unwanted: unknown;
    let moved = false;
    // Re-checked inside the write: the caller's budget, and a mark, terminal or switch that changed since the check.
    this.options.write((records) => {
      try { assertWanted(); }
      catch (error) { unwanted = error; return []; }
      const current = records.find((candidate) => candidate.cairnAgentId === cairnAgentId);
      moved = !isDeepStrictEqual(current?.attached, record.attached) || current?.lastBoundTerminalId !== record.lastBoundTerminalId
        || current?.switch !== undefined;
      return moved ? [] : [{ cairnAgentId, attached: null }];
    });
    const marked = (await this.records()).some((after) => after.cairnAgentId === cairnAgentId && after.attached !== undefined);
    if (!marked) return undefined;
    if (unwanted !== undefined) throw unwanted as Error;
    if (moved) return "the agent changed";
    throw new UnrecordedDismissal("restart sweep: the dismissal could not be recorded");
  }

  /** Cancel for a saved switch: of a missing agent it is the dismissal, so nothing starts it afterwards. */
  public async cancelSwitch(cairnAgentId: string, assertWanted: () => void, keepClosed = false): Promise<MissingCancel> {
    await this.idle();
    if (!this.worked) return "waiting";
    if (this.options.run.missing?.has(cairnAgentId) !== true) return "not-missing";
    let refused: string | undefined;
    let closed: SavedSwitch | undefined;
    try { refused = await this.dismiss(cairnAgentId, assertWanted, (saved) => { closed = saved; }, keepClosed); }
    catch (error) {
      if (!(error instanceof UnrecordedDismissal)) throw error;
      return "unrecorded";
    }
    if (refused === undefined) return closed === undefined ? "not-missing" : { cancelled: closed };
    // Back after all, so it lives and its switch only closes.
    if (refused === "the agent is back" || refused === "not in the list") return "not-missing";
    return refused === "still waiting for Herdr" || refused === "the agent changed" ? "waiting" : "running";
  }

  /** The host link dropped with Herdr unchanged: starts stop, and what is listed stays readable here. */
  public linkLost(): void {
    const kept = this.worked ? this.lists : this.kept;
    this.reset();
    this.kept = kept;
  }

  /** A new connection to Herdr, or none: what it did about starts no longer holds. */
  public reset(): void {
    this.kept = undefined;
    this.gateRefusal = undefined;
    // Whether a start in flight worked is no longer watched.
    const { missing } = this.options.run;
    for (const [cairnAgentId, entry] of missing ?? []) {
      // An open switch starts it itself; calling it unseen would offer a resume with the old mode.
      if (entry.reason === RESTARTING_REASON && entry.switchOpen !== true) missing?.set(cairnAgentId, { ...entry, reason: "started but not seen" });
    }
    this.epoch += 1;
    this.lists = undefined;
    this.attempts.clear();
    this.switchStarts?.reset();
    this.pauses.clear();
    this.resets.clear();
    this.logged.clear();
    this.refusedIds.clear();
    this.worked = false;
    this.gateAskAfter = 0;
  }

  public stop(): void {
    this.reset();
  }

  public listed(lists: RestartLists): void {
    if (this.lists !== undefined && this.lists.generation !== lists.generation) this.reset();
    this.lists = lists;
    this.kept = undefined;
    this.run();
  }

  /** Settles once no list is being worked through; a start in flight is not waited for. */
  public async idle(): Promise<void> {
    while (this.running !== undefined) await this.running;
  }

  /** Settles once the starts now in flight have answered and what followed them is done. */
  public async settled(): Promise<void> {
    await this.idle();
    await Promise.all(this.starts.keys());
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
    const { missing } = this.options.run;
    if (lists === undefined || missing === undefined) return;
    if (this.options.gate === undefined) missing.clear();
    if (missing.size > 0 && !await this.dropLeft(missing, lists, epoch)) return;
    // Asking the gate runs Herdr's config check in a new process, so only a missing agent asks.
    const restoreOff = missing.size === 0 || await this.restoreOff(lists.generation);
    if (epoch !== this.epoch) return;
    // The check takes long enough for the records to have moved.
    const store = missing.size === 0 && this.switchStarts === undefined ? undefined : await this.readWritten();
    if (epoch !== this.epoch || (store !== undefined && store.kind !== "ok")) return;
    if (!await this.restoreMissing(store?.records ?? [], missing, restoreOff, lists, epoch)) return;
    this.worked = true;
    await this.switchStarts?.pass(store?.records ?? [], lists, epoch);
  }

  /** False where the connection changed under it. */
  private async restoreMissing(records: readonly AgentIdentityRecord[], missing: Map<string, MissingAgent>, restoreOff: boolean,
    lists: RestartLists, epoch: number): Promise<boolean> {
    for (const record of records) {
      const entry = missing.get(record.cairnAgentId);
      if (entry === undefined || holdsHarnessRestart(record)) continue;
      // A dropped mark leaves nothing to start from, and must not stop the agents after it.
      if (record.attached === undefined) {
        this.options.run.forget(record.cairnAgentId);
        continue;
      }
      if (record.switch !== undefined && record.switch.state !== "closed") {
        this.report({ cairnAgentId: record.cairnAgentId, paneId: this.options.run.pane(record.cairnAgentId, lists.panes)?.paneId,
          reason: record.switch.state === "stopped" ? "switch stopped" : RESTARTING_REASON, switchOpen: true });
        continue;
      }
      if (!restoreOff) {
        missing.set(record.cairnAgentId, { reason: WAITING_REASON });
        continue;
      }
      const found = await this.consider(record, entry, records, lists, epoch);
      if (epoch !== this.epoch) return false;
      this.report(found);
    }
    return true;
  }

  /** The agents proved back, forgotten, or whose pane a person closed. False where this pass must stop. */
  private async dropLeft(missing: Map<string, MissingAgent>, lists: RestartLists, epoch: number): Promise<boolean> {
    const store = await this.readWritten();
    if (store.kind !== "ok" || epoch !== this.epoch) return false;
    let read: Promise<ReadonlyMap<number, string>> | undefined;
    const sessions = () => read ??= this.options.claudeSessions();
    const { run } = this.options;
    for (const cairnAgentId of missing.keys()) {
      const record = store.records.find((candidate) => candidate.cairnAgentId === cairnAgentId);
      if (record !== undefined && run.closed(record, lists.panes)) {
        missing.delete(cairnAgentId);
        continue;
      }
      const back = record === undefined ? undefined : await this.isBack(record, lists, sessions);
      if (epoch !== this.epoch) return false;
      if (record === undefined) run.forget(cairnAgentId);
      else if (back !== undefined) this.back(cairnAgentId, back);
    }
    return true;
  }

  private back(cairnAgentId: string, paneId: string): void {
    this.options.run.forget(cairnAgentId);
    this.options.log(`restart sweep: pane ${paneId}: back`);
  }

  private async readWritten(): Promise<AgentIdentityStoreRead> {
    await this.options.idle();
    return await this.options.read();
  }

  /** The gate forgets its answer when told of a generation, so it is told of each one only once. */
  private async restoreOff(generation: number): Promise<boolean> {
    const epoch = this.epoch;
    if (this.gateGeneration !== generation) {
      this.gateGeneration = generation;
      this.gateAskAfter = 0;
      this.options.gate?.generationChanged(generation);
    }
    if (this.options.now() < this.gateAskAfter) return false;
    // Without a gate there is no restore setting to hold a start back for.
    const refusal = await this.options.gate?.verify();
    // A reset during the check already forgot the answer.
    if (epoch !== this.epoch) return false;
    if (refusal !== undefined) {
      this.gateAskAfter = this.options.now() + GATE_RETRY_MS;
      if (refusal !== this.gateRefusal) this.options.log(`restart sweep: nothing restarts: ${refusal}${this.options.gate!.detail && ` (${this.options.gate!.detail})`}`);
    }
    this.gateRefusal = refusal;
    return refusal === undefined;
  }

  private report({ cairnAgentId, paneId, reason, switchOpen }: RestartEntry & MissingAgent): void {
    const before = this.options.run.missing?.get(cairnAgentId);
    // Dismissed, or a newer Herdr run replaced the list, while this pass was reading.
    if (before === undefined) return;
    this.options.run.missing?.set(cairnAgentId, { reason, ...(switchOpen === true ? { switchOpen } : {}) });
    if (before.reason !== reason) this.options.log(`restart sweep: pane ${paneId ?? "none"}: ${reason}`);
  }

  private async consider(record: AgentIdentityRecord, before: MissingAgent, records: readonly AgentIdentityRecord[],
    lists: RestartLists, epoch: number): Promise<RestartEntry> {
    const { cairnAgentId } = record;
    const entry = (reason: RestartReason, paneId: string | undefined): RestartEntry => ({ cairnAgentId, paneId, reason });
    const pane = this.options.run.pane(cairnAgentId, lists.panes);
    if (pane === undefined) this.attempts.delete(cairnAgentId);
    const attempt = this.attempts.get(cairnAgentId);
    if (attempt?.phase === "starting") return entry(RESTARTING_REASON, pane?.paneId);
    if (attempt?.phase === "started") return entry("started but not seen", pane?.paneId);
    if (attempt?.phase === "refused") return entry(attempt.reason, pane?.paneId);
    // The list can put the old session on an agent that never resumed it, which the binder then follows.
    const bound = lists.panes.find((candidate) => candidate.terminalId === record.lastBoundTerminalId);
    if (bound !== undefined) {
      const occupied = lists.agents.some((agent) => agent.terminal_id === bound.terminalId);
      return entry(occupied ? "another session" : before.reason ?? WAITING_REASON, bound.paneId);
    }
    const assessed = await this.assess(record, records, pane, lists);
    if (epoch !== this.epoch) return entry(WAITING_REASON, pane?.paneId);
    if (assessed.kind === "reason") return entry(assessed.reason, assessed.paneId);
    return await this.startWhenEmpty(record, assessed, attempt, epoch);
  }

  /** The last conditions, with the process read behind the ones that cost nothing. */
  private async startWhenEmpty(record: AgentIdentityRecord, candidate: Extract<Assessment, { kind: "candidate" }>, attempt: Attempt | undefined,
    epoch: number): Promise<RestartEntry> {
    const { pane } = candidate;
    const { cairnAgentId } = record;
    const { paneId, terminalId } = pane;
    const entry = (reason: RestartReason): RestartEntry => ({ cairnAgentId, paneId, reason });
    const paused = attempt?.phase === "paused" && this.options.now() < attempt.until;
    // What stopped the last try stays in view while the next one is awaited.
    const waiting = (attempt?.phase === "paused" ? attempt.reason : undefined) ?? WAITING_REASON;
    if (paused || !this.options.ready() || this.inFlight >= STARTS_AT_ONCE) return entry(waiting);
    const shell = await this.shellState(paneId);
    // A new connection during any read above: these lists no longer describe anything.
    if (epoch !== this.epoch) return entry(WAITING_REASON);
    if (shell !== "empty") {
      if (shell === "not proved empty") this.attempts.set(cairnAgentId, this.pause(cairnAgentId, terminalId));
      return entry(WAITING_REASON);
    }
    const launched = await this.launch(cairnAgentId, epoch, async () => {
      this.attempts.set(cairnAgentId, { terminalId, phase: "starting" });
      await this.start(record, candidate);
    });
    return entry(launched ? RESTARTING_REASON : WAITING_REASON);
  }

  /** Runs a start under the upgrade lock; false where the lock is not to be had. */
  private async launch(cairnAgentId: string, epoch: number, work: () => Promise<void>): Promise<boolean> {
    if ((this.upgradeLock === undefined && !await this.takeUpgradeLock()) || epoch !== this.epoch) {
      this.freeUpgradeLock();
      return false;
    }
    this.inFlight += 1;
    const started: Promise<void> = work()
      .catch((error: unknown) => this.options.log("restart sweep: start failed", error))
      .finally(() => {
        this.inFlight -= 1;
        this.freeUpgradeLock();
        this.starts.delete(started);
        this.run();
      });
    this.starts.set(started, cairnAgentId);
    return true;
  }

  /** The pane a switch belongs to: its own terminal, or the one that holds its agent after a Herdr restart. */
  private switchHome(record: AgentIdentityRecord, saved: SavedSwitch, lists: RestartLists):
    Readonly<{ pane: ListedPane; restored: boolean }> | undefined {
    const own = lists.panes.find((pane) => pane.terminalId === saved.home.terminalId);
    if (own !== undefined) return { pane: own, restored: false };
    const restored = this.options.run.pane(record.cairnAgentId, lists.panes);
    return restored === undefined ? undefined : { pane: restored, restored: true };
  }

  private createSwitchStarts(switches: SwitchStartOptions): SwitchStarts {
    const options = this.options;
    return new SwitchStarts({
      switches, now: options.now, processInfo: options.processInfo, resume: options.resume, log: options.log,
      ready: () => options.ready() && this.inFlight < STARTS_AT_ONCE,
      home: (record, saved, lists) => this.switchHome(record, saved, lists),
      restoreOff: async (generation) => await this.restoreOff(generation),
      gatewaysMoving: options.gatewaysMoving,
      holds: async (record, paneId) => {
        try {
          const info = await options.processInfo(paneId);
          if (record.agentKind === "gemini") {
            const pane = await switches.readPane(paneId);
            if (pane !== undefined && await options.geminiBack(pane, info, record.tuple.value)) return true;
            // A starting agy holds no lock yet, so one whose arguments name the conversation is waited for.
            return argvNamesSession("gemini", info, record.tuple.value) ? undefined : false;
          }
          if (record.agentKind === "muse") {
            const held = await options.muse?.backProcess(info);
            return held && (held.sessionId === record.tuple.value ? held.pid : false);
          }
          if (record.agentKind === "codex") return codexResumes(info, record.tuple.value);
          if (argvNamesSession("claude", info, record.tuple.value)) return true;
          const named = await options.claudeSessions();
          return foregroundPids(info).some((pid) => named.get(pid) === record.tuple.value);
        } catch (error) {
          this.logOnce(`restart sweep: pane ${paneId}: processes unread`, error);
          return undefined;
        }
      },
      runningElsewhere: async (record) => {
        return await this.conversationHeld(record, "own read");
      },
      refusal: async (record, records, pane, lists, saved) => {
        const assessed = await this.assess(record, records, pane, lists, saved);
        return assessed.kind === "reason" ? { reason: assessed.reason } : { folder: assessed.folder };
      },
      shellState: async (paneId) => await this.shellState(paneId),
      platform: options.platform, procRoot: options.procRoot,
      full: () => this.inFlight >= STARTS_AT_ONCE,
      launch: async (cairnAgentId, work) => await this.launch(cairnAgentId, this.epoch, work),
      current: (epoch) => epoch === this.epoch,
      passes: (error) => !error.routeMissing && !error.final && !error.asks && !error.paid
        // Asked again: the session-live answer can be about the process that is just ending.
        && (PASSING_REFUSALS.has(error.code) || error.code === "session-live"),
      refusalWords: (error) => error.asks ? "waiting for you" : error.paid ? (error.refusalCause?.includes("Grok") ? "Grok account" : "paid key") : error.routeMissing ? "no login route"
        // The words Save refuses the same route with.
        : error.refusalCause === AGENT_SWITCH_REFUSALS.routeChanged ? error.refusalCause
        // The words the page already has for a terminal to leave for a new one.
        : error.refusalCause === TERMINAL_NOT_RESET ? "Prompt not proved"
        : FINAL_REASONS.get(error.code) ?? "start refused",
    });
  }

  /**
   * The pane the agent is back in. An entry left from before the restart can list the session, so a
   * process has to name it too.
   */
  private async isBack(record: AgentIdentityRecord, lists: RestartLists,
    sessions: () => Promise<ReadonlyMap<number, string>>): Promise<string | undefined> {
    const home = this.options.run.pane(record.cairnAgentId, lists.panes)?.terminalId;
    const panes = new Set(lists.agents.filter((agent) => supportedAgentKindFor(agent.agent) === record.agentKind
      && (record.agentKind === "muse" || listedTuple(agent)?.value === record.tuple.value
        || [record.lastBoundTerminalId, record.launchTerminalId, home].includes(agent.terminal_id)
        || agent.pane_id === record.launchPaneId)).map((agent) => agent.pane_id));
    for (const paneId of panes) {
      try {
        const info = await this.options.processInfo(paneId);
        if (await this.matchesConversation(record, paneId, info, lists, sessions)) return paneId;
      } catch (error) {
        this.logOnce(`restart sweep: pane ${paneId}: processes unread`, error);
      }
    }
    return undefined;
  }

  private async matchesConversation(record: AgentIdentityRecord, paneId: string, info: unknown, lists: RestartLists,
    sessions: () => Promise<ReadonlyMap<number, string>>): Promise<boolean> {
    if (record.agentKind === "gemini") {
      const terminalId = lists.panes.find((pane) => pane.paneId === paneId)?.terminalId;
      return terminalId !== undefined && await this.options.geminiBack({ paneId, terminalId }, info, record.tuple.value);
    }
    if (record.agentKind === "muse") {
      const held = await this.options.muse?.backProcess(info);
      return Boolean(held && held.sessionId === record.tuple.value);
    }
    if (argvNamesSession(record.agentKind === "codex" ? "codex" : "claude", info, record.tuple.value)) return true;
    if (record.agentKind !== "claude") return false;
    const named = await sessions();
    return foregroundPids(info).some((pid) => named.get(pid) === record.tuple.value);
  }

  /** A list arrives every few seconds; one cause is printed once per connection. */
  private logOnce(message: string, error: unknown): void {
    if (this.logged.has(message)) return;
    this.logged.add(message);
    this.options.log(message, error);
  }

  private async assess(record: AgentIdentityRecord, records: readonly AgentIdentityRecord[], pane: ListedPane | undefined,
    lists: RestartLists, saved?: SavedSwitch): Promise<Assessment> {
    const reason = (value: RestartReason): Assessment => ({ kind: "reason", reason: value, paneId: pane?.paneId });
    if (pane === undefined) return reason("no pane");
    const { agentKind } = record;
    const precheck = await this.sessionFolderReason(record, pane, saved);
    if (precheck !== undefined) return reason(precheck);
    // A switch has its own terminal and mark; older records of that terminal do not stand against it.
    const held = heldElsewhere(record, records, pane, lists, this.options.run, saved !== undefined);
    if (held !== undefined) return reason(held);
    if (resumableKind(agentKind) === undefined) return reason("not supported yet");
    if (agentKind === "codex" && record.codexProfileDigest !== undefined) return reason("pinned profile");
    // The record's own launch terminal means someone started it here; a refused start puts the old one back.
    if (saved === undefined && (record.attached?.tried === pane.terminalId || record.launchTerminalId === pane.terminalId)) {
      return reason("started but not seen");
    }
    // Decided once: the GitHub check, the setup line and the pane check all use this folder.
    const place = saved?.home ?? record.attached!;
    const folders = startFolders(agentKind, place);
    let folder: string | undefined;
    for (const candidate of folders) {
      if (await this.options.folderExists(candidate)) { folder = candidate; break; }
    }
    if (folder === undefined) return reason("folder gone");
    // A pane fact that did not read is left out of the list, which says nothing either way.
    if (pane.cwd === undefined) return reason(WAITING_REASON);
    const named = (cwd: string) => saved !== undefined && this.options.platform === "win32" ? withoutClosingSeparator(cwd) : cwd;
    if (named(pane.cwd) !== named(place.cwd)) return reason("another folder");
    const unfit = this.settingsReason(record, saved);
    if (unfit !== undefined) return reason(unfit);
    try { if (agentKind === "claude") await this.options.checkProfile(record.tuple.value); }
    catch (error) {
      this.logOnce(`restart sweep: pane ${pane.paneId}: pinned Claude profile`, error);
      return reason("pinned profile");
    }
    return { kind: "candidate", pane, folder, shut: folders.slice(0, folders.indexOf(folder)) };
  }

  private settingsReason({ agentKind, lastName, launchSettings }: AgentIdentityRecord, saved: SavedSwitch | undefined): RestartReason | undefined {
    // A switch names its own mode, so it needs no saved settings.
    if (lastName === undefined || !isValidAgentName(lastName)) return "no name or settings recorded";
    if (agentKind === "muse" && saved === undefined) return undefined;
    const mode = (saved ?? launchSettings)?.permissionMode;
    if (mode === undefined) return "no name or settings recorded";
    return mode === "bypass" && !this.options.allowBypass ? "bypass not allowed" : undefined;
  }

  private async sessionFolderReason(record: AgentIdentityRecord, pane: ListedPane, saved: SavedSwitch | undefined): Promise<RestartReason | undefined> {
    const { agentKind } = record;
    if (agentKind === "muse" && (this.options.platform !== "darwin" || this.options.muse === undefined)) return "not supported yet";
    // A switch has its own folder to check instead of the attached mark.
    if (saved === undefined && (agentKind === "gemini" || agentKind === "muse")) return await this.folderReason(record, pane);
    return undefined;
  }

  private async folderReason(record: AgentIdentityRecord, pane: ListedPane): Promise<RestartReason | undefined> {
    if (!await this.options.folderExists(record.attached!.cwd)) return "folder gone";
    // A pane fact that did not read is left out of the list, which says nothing either way.
    if (pane.cwd === undefined) return WAITING_REASON;
    return pane.cwd === record.attached!.cwd ? undefined : "another folder";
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

  private async takeUpgradeLock(): Promise<boolean> {
    try { this.upgradeLock = await this.options.takeUpgradeLock(); }
    catch (error) { this.logOnce("restart sweep: upgrade lock unread", error); }
    return this.upgradeLock !== undefined;
  }

  private freeUpgradeLock(): void {
    if (this.inFlight > 0) return;
    this.upgradeLock?.release();
    this.upgradeLock = undefined;
  }

  private async start(record: AgentIdentityRecord, { pane, folder, shut }: Extract<Assessment, { kind: "candidate" }>): Promise<void> {
    const { cairnAgentId } = record;
    const startFolder = folder === pane.cwd ? undefined : folder;
    const { terminalId, paneId } = pane;
    const epoch = this.epoch;
    let next: Attempt | undefined;
    try {
      // Read once, just before the start: it may run in a pane Herdr lists no session for, or outside Herdr.
      const elsewhere = await this.conversationHeld(record);
      if (epoch !== this.epoch) return;
      if (shut.length > 0) this.options.log(`restart sweep: pane ${paneId}: ${shut.join(", ")} cannot be entered; starting in ${folder}`);
      if (elsewhere !== false) {
        next = this.heldBack(record, terminalId, elsewhere);
      } else if (!await this.markTried(cairnAgentId, terminalId)) {
        this.options.log(`restart sweep: pane ${paneId}: the attempt could not be recorded`);
        next = this.pause(cairnAgentId, terminalId);
      } else {
        // Nothing is typed after a changed connection, and the terminal may live on, so the mark is taken back.
        if (epoch !== this.epoch) {
          await this.markTried(cairnAgentId, undefined, terminalId);
          return;
        }
        await this.options.resume({ type: "session.resume", kind: resumableKind(record.agentKind) ?? "claude", unasked: true, name: record.lastName!, paneId, terminalId,
          cwd: record.attached!.cwd, sessionId: record.tuple.value, ...(startFolder === undefined ? {} : { startFolder }),
          // The probes before the launch take seconds, in which the conversation can be opened by hand.
          ...(record.agentKind === "gemini" || record.agentKind === "muse"
            ? { stillFree: async () => {
              const held = await this.conversationHeld(record, "own read");
              return record.agentKind === "muse" && held === undefined ? undefined : held === false;
            } } : {}) });
        next = { terminalId, phase: "started" };
      }
    } catch (error) {
      next = await this.unreset(record, terminalId, error) ?? await this.refused(record, terminalId, error);
    }
    if (epoch === this.epoch && next !== undefined) this.attempts.set(cairnAgentId, next);
  }

  /** Only a conversation seen elsewhere is final; every other doubt is read again later. */
  private heldBack({ cairnAgentId, agentKind }: AgentIdentityRecord, terminalId: string, elsewhere: true | "another agy" | undefined): Attempt {
    if (elsewhere === true) return { terminalId, phase: "refused", reason: "running elsewhere" };
    if (elsewhere === "another agy") return this.pause(cairnAgentId, terminalId, "another Gemini agent runs here");
    if (agentKind === "muse") return this.pause(cairnAgentId, terminalId, "lock unreadable");
    const unread = this.options.platform === "win32" ? "agy processes unreadable" : "lock unreadable";
    return this.pause(cairnAgentId, terminalId, agentKind === "gemini" ? unread : undefined);
  }

  private async conversationHeld(record: AgentIdentityRecord, read: "shared" | "own read" = "shared") {
    if (record.agentKind === "muse") return await this.options.muse?.held(record.tuple.value);
    if (record.agentKind === "gemini") return await this.geminiElsewhere(record, read);
    return await this.runningElsewhere(record);
  }

  /** "another agy" is one whose conversation cannot be told; undefined where nothing can be read. */
  private async geminiElsewhere({ cairnAgentId, tuple }: AgentIdentityRecord, read: "shared" | "own read" = "shared",
  ): Promise<boolean | "another agy" | undefined> {
    if (this.options.platform !== "win32") return await this.options.geminiHeld(tuple.value);
    // An earlier start's read is too old to stand for the moment before the line is typed.
    const lines = await (read === "own read" ? this.options.agyProcesses()
      : this.agyRead ??= this.options.agyProcesses().finally(() => { this.agyRead = undefined; }));
    if (lines === undefined) return undefined;
    let records: readonly AgentIdentityRecord[];
    try { records = await this.records(); }
    catch (error) {
      this.logOnce("restart sweep: agents unread", error);
      return undefined;
    }
    const holder = await geminiElsewhereOnWindows({
      conversation: tuple.value,
      otherSaved: new Set(records
        .filter((other) => other.cairnAgentId !== cairnAgentId && other.agentKind === "gemini").map((other) => other.tuple.value)),
      processes: lines,
      panes: async () => (read === "own read" ? await this.options.listAgents() : this.lists?.agents ?? []).flatMap((row) => {
        const conversation = row.agent === "agy" ? listedTuple(row)?.value : undefined;
        return conversation === undefined ? [] : [{ paneId: row.pane_id, conversation }];
      }),
      processInfo: async (paneId) => await this.options.processInfo(paneId),
      table: async () => await this.options.processTable(),
      onUnread: (error) => this.logOnce("restart sweep: agy panes unread", error),
    });
    if (holder === undefined) return undefined;
    return holder === "another" ? "another agy" : holder === "this";
  }

  /** Claude's or Codex's; undefined where it cannot be told. */
  private async runningElsewhere({ agentKind, tuple }: AgentIdentityRecord): Promise<boolean | undefined> {
    if (agentKind === "claude") return (await this.options.liveClaudeSessions())?.has(tuple.value);
    return (await this.options.commandLines())?.some((line) => {
      const words = line.split(/\s+/u).map((word) => word.replace(/^["']|["']$/gu, ""));
      return words.includes(tuple.value) && words.some((word) => /(?:^|[\\/])codex[^\\/]*$/iu.test(word));
    });
  }

  private async refused({ cairnAgentId, agentKind, launchSettings }: AgentIdentityRecord, terminalId: string, error: unknown): Promise<Attempt> {
    // One agent's refusals are logged once per connection, however often it is tried.
    if (!this.refusedIds.has(cairnAgentId)) this.options.log("restart sweep: start not confirmed", error);
    this.refusedIds.add(cairnAgentId);
    // Anything that may have reached the pane is looked at, never started again.
    if (!(error instanceof LocalResumeRefusal) || !error.unwritten) return { terminalId, phase: "started" };
    if (error.asks) {
      // Nothing was started, so a later connection may try this terminal again.
      await this.markTried(cairnAgentId, undefined, terminalId);
      return { terminalId, phase: "refused", reason: "waiting for you" };
    }
    if (error.paid) {
      const name = launchSettings?.paidKey;
      return { terminalId, phase: "refused", reason: isGrokAccount(name) ? "Grok account" : name === undefined ? "paid key" : `paid key ${name}` };
    }
    const verdict = agentKind === "gemini" ? geminiRefusalVerdict(error.code, error.refusalCause)
      : agentKind === "muse" ? museRefusalVerdict(error.code, error.refusalCause) : undefined;
    if (verdict?.retry === false) return { terminalId, phase: "refused", reason: verdict.reason };
    if (verdict === undefined && (error.routeMissing || error.final || !PASSING_REFUSALS.has(error.code))) {
      const reason = error.routeMissing ? "no login route" : FINAL_REASONS.get(error.code) ?? "start refused";
      return { terminalId, phase: "refused", reason };
    }
    await this.markTried(cairnAgentId, undefined, terminalId);
    return this.pause(cairnAgentId, terminalId, verdict?.reason);
  }

  /** Each try types into the pane, so the tries end. Undefined for any other refusal. */
  private async unreset({ cairnAgentId }: AgentIdentityRecord, terminalId: string, error: unknown): Promise<Attempt | undefined> {
    if (!(error instanceof LocalResumeRefusal) || !error.unwritten || error.refusalCause !== TERMINAL_NOT_RESET) return undefined;
    const tries = (this.resets.get(cairnAgentId) ?? 0) + 1;
    this.resets.set(cairnAgentId, tries);
    if (tries >= REFUSALS_BEFORE_STOPPING) return { terminalId, phase: "refused", reason: NOT_READY };
    await this.markTried(cairnAgentId, undefined, terminalId);
    return this.pause(cairnAgentId, terminalId);
  }

  private pause(cairnAgentId: string, terminalId: string, reason?: RestartReason): Attempt {
    const pause = Math.min((this.pauses.get(cairnAgentId) ?? FIRST_PAUSE_MS / 2) * 2, LONGEST_PAUSE_MS);
    this.pauses.set(cairnAgentId, pause);
    return { terminalId, phase: "paused", until: this.options.now() + pause, reason };
  }

  /** True only once the store reads back what was asked for. */
  private async markTried(cairnAgentId: string, tried: string | undefined, only?: string): Promise<boolean> {
    this.options.write((records) => {
      const record = records.find((record) => record.cairnAgentId === cairnAgentId);
      const attached = record?.attached;
      if (record === undefined || attached === undefined || (tried !== undefined && holdsHarnessRestart(record))) return [];
      const { tried: before, ...mark } = attached;
      return before === tried || (only !== undefined && before !== only) ? [] : [{ cairnAgentId, attached: tried === undefined ? mark : { ...mark, tried } }];
    });
    await this.options.idle();
    const store = await this.options.read();
    const record = store.kind === "ok" ? store.records.find((candidate) => candidate.cairnAgentId === cairnAgentId) : undefined;
    if (record?.attached === undefined || record.attached.tried !== tried) return false;
    if (tried === undefined || !holdsHarnessRestart(record)) return true;
    await this.markTried(cairnAgentId, undefined, tried);
    return false;
  }
}

/** Where to start the agent, best first. Only Claude is taken back to a folder of its own. */
function startFolders(agentKind: string, { cwd, agentFolder }: Readonly<{ cwd: string; agentFolder?: string }>): readonly string[] {
  const own = agentKind === "claude" ? agentFolder : undefined;
  return own === undefined ? [cwd] : [own, cwd];
}

/** Whether a start can go into the folder. One that cannot be read is left for the pane to answer. */
export async function canEnterFolder(path: string, report: (message: string, error: unknown) => void): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return (await stat(path)).isDirectory();
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EACCES") return false;
    report("restart sweep: folder unread", error);
    return true;
  }
}

function resumableKind(agentKind: string): LocalResume["kind"] | undefined {
  return agentKind === "claude" || agentKind === "codex" || agentKind === "gemini" || agentKind === "muse" ? agentKind : undefined;
}

function foregroundPids(info: unknown): number[] {
  const { foreground_processes: front } = (info ?? {}) as { foreground_processes?: unknown };
  return Array.isArray(front) ? front.flatMap((process: { pid?: unknown } | null) => typeof process?.pid === "number" ? [process.pid] : []) : [];
}

/** The not-back list's by-hand resume line; absent where `cairn lane resume` would refuse it. */
function resumeCommand(record: AgentIdentityRecord, records: readonly AgentIdentityRecord[], reason: RestartReason,
  run: HerdrRun, lists: RestartLists, platform: NodeJS.Platform, readsMuse: boolean): string | undefined {
  const pane = run.pane(record.cairnAgentId, lists.panes);
  const kind = resumableKind(record.agentKind);
  const { lastName, attached, tuple, codexProfileDigest } = record;
  if (!BY_HAND.has(reason) || kind === undefined || (kind === "muse" && (platform !== "darwin" || !readsMuse))
    || attached === undefined || codexProfileDigest !== undefined
    || lastName === undefined || !isValidAgentName(lastName) || !isResumeSessionId(tuple.value)
    || pane?.cwd !== attached.cwd || heldElsewhere(record, records, pane, lists, run) !== undefined) return undefined;
  return shellCommandLine(platform, ["cairn", "lane", "resume", lastName, "--kind", kind, "--pane", pane.paneId,
    "--terminal", pane.terminalId, "--cwd", attached.cwd, "--session", tuple.value]);
}

/** Whether the pane's Codex was started on this session; its global flags may stand before the command. */
function codexResumes(info: unknown, sessionId: string): boolean | undefined {
  const argv = harnessArgv(info);
  return argv?.some((word, index) => word === sessionId && argv[index - 1] === "resume");
}

/** The Windows shell's pid, while it alone is in front. */
function loneShellPid(info: unknown): number | undefined {
  const { shell_pid: shell, foreground_processes: front } = (info ?? {}) as { shell_pid?: unknown; foreground_processes?: unknown };
  return typeof shell === "number" && Array.isArray(front) && front.length === 1 && (front[0] as { pid?: unknown } | null)?.pid === shell
    ? shell : undefined;
}

/** Why another pane, agent or record stands between this record and its own pane. */
function heldElsewhere(record: AgentIdentityRecord, records: readonly AgentIdentityRecord[], pane: ListedPane,
  lists: RestartLists, run: HerdrRun, ownTerminal = false): RestartReason | undefined {
  const { value, source, agent, kind } = record.tuple;
  const same = (session: ListedPane["session"]) => session?.value === value && session.source === source
    && session.agent === agent && session.kind === kind;
  const others = records.filter((other) => other.cairnAgentId !== record.cairnAgentId);
  if (others.some((other) => !ownTerminal && other.attached !== undefined && run.holds(other, pane))
    || (record.agentKind !== "muse" && (lists.panes.some((other) => other.paneId !== pane.paneId && same(other.session))
      || lists.agents.some((other) => other.pane_id !== pane.paneId && same(listedTuple(other)))))) {
    return "held by two panes";
  }
  if ((!ownTerminal && (pane.agent !== undefined || lists.agents.some((other) => other.pane_id === pane.paneId)))
    // A restored shell lists the last Gemini conversation it saw, with no agent behind it.
    || (record.agentKind !== "gemini" && record.agentKind !== "muse" && pane.session !== undefined && !same(pane.session))
    || (!ownTerminal && (record.attached?.otherSession === true
      || others.some((other) => other.lastBoundTerminalId === pane.terminalId || other.launchTerminalId === pane.terminalId)))) {
    return "another session";
  }
  return undefined;
}
