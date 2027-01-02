import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { LaunchEnvironment, LaunchEnvironmentUncheckedReason } from "@cairn/contract";
import {
  Deadline,
  HerdrDaemonClientError,
  HerdrDaemonGenerationError,
  monotonicNowMs,
  type MonotonicClock,
} from "@cairn/herdr-client";

import { readEnvProbeFrame, readPaneCodexContext, type PaneCodexContext } from "./env-probe-frame.ts";
import type { UplinkTimer } from "./uplink/socket.ts";

/** One herdr call made on the probe's own deadline, outside the executor's admission. */
export type EnvironmentProbeDaemon = Readonly<{
  request(
    method: string,
    params: Readonly<Record<string, unknown>>,
    expectedResultType: string,
    options: Readonly<{ deadline: Deadline; expectedGeneration: number }>,
  ): Promise<Readonly<Record<string, unknown>>>;
}>;

export type WindowsProbePane = Readonly<{
  root: string;
  nonce: string;
  signal: AbortSignal;
  work: Deadline;
  clock: MonotonicClock;
  timer: UplinkTimer;
  foregroundShell(): Promise<string | undefined>;
  send(text: string): Promise<void>;
  read(): Promise<string | undefined>;
  pause(): Promise<void>;
}>;

export type EnvironmentProbeOptions = Readonly<{
  daemon: EnvironmentProbeDaemon;
  /** `<stateRoot>/env-probe.json`: the nonces whose workspaces this machine may still hold. */
  statePath: string;
  nodePath: string;
  helperPath: string;
  homeDirectory: string;
  codexProbeDirectory?: string;
  platform: NodeJS.Platform;
  onDiagnostic: (message: string) => void;
  clock?: MonotonicClock;
  timer?: UplinkTimer;
  /** Waits between polls; a test resolves it at once. */
  pause?: (milliseconds: number) => Promise<void>;
  newNonce?: () => string;
  /** The pane CLI reading's shell text, completion check and collector; runs only with codexProbeDirectory, the spawn root. */
  paneHarness?: Readonly<{ command(directory: string): string; done(directory: string): boolean; collect(directory: string): void }>;
  windowsHarness?: Readonly<{ workMs: number; closeMs: number; observe(pane: WindowsProbePane): Promise<void> }>;
  onAfterProbe?: (daemon: EnvironmentProbeDaemon, generation: number, deadline: Deadline) => Promise<void>;
}>;

const ENV_PROBE_LABEL_PREFIX = "cairn-env-probe-";
export const ENV_PROBE_WORK_MILLISECONDS = 12_000;
export const ENV_PROBE_CLOSE_MILLISECONDS = 15_000;
const ENV_PROBE_INTERVAL_MILLISECONDS = 60 * 60 * 1000;
export const ENV_PROBE_RECONNECT_MIN_MILLISECONDS = 10 * 60 * 1000;
const ENV_PROBE_MAX_CLOSE_FAILURES = 3;
const POLL_MILLISECONDS = 200;
const READ_LINES = 200;
const QUALIFIED_SHELLS = new Set(["zsh", "bash", "sh"]);
// Both shells get one pattern: the typed line always names the helper file.
const HISTORY_PATTERN = "*env-probe.js*";

type ProbeRecord = { nonce: string; workspaceId?: string; closeFailures: number; closed?: true };

type ProbeOutcome =
  | Readonly<{ status: "present" | "absent"; codex?: PaneCodexContext }>
  | Readonly<{ status: "could-not-check"; reason: LaunchEnvironmentUncheckedReason }>;

type Observation = Readonly<{ outcome: ProbeOutcome; observedAtMilliseconds: number; generation: number }>;

class ProbeStopped extends Error {}

class ProbeStepFailed extends Error {
  public readonly reason: LaunchEnvironmentUncheckedReason;

  public constructor(reason: LaunchEnvironmentUncheckedReason) {
    super(reason);
    this.reason = reason;
  }
}

const systemTimer: UplinkTimer = {
  setTimeout: (callback, delayMilliseconds) => setTimeout(callback, delayMilliseconds),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function envProbeLabel(nonce: string): string {
  return `${ENV_PROBE_LABEL_PREFIX}${nonce}`;
}

/** POSIX single quoting: every `'` is written as `'\''`. */
export function quoteForPosixShell(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** The whole line typed into the probe pane: two quoted paths and the nonce, nothing else. */
export function envProbeCommandLine(nodePath: string, helperPath: string, nonce: string): string {
  return `${quoteForPosixShell(nodePath)} ${quoteForPosixShell(helperPath)} ${nonce}`;
}

export function foregroundShellName(processInfo: unknown): string | undefined {
  if (typeof processInfo !== "object" || processInfo === null) {
    return undefined;
  }
  const info = processInfo as Record<string, unknown>;
  const foreground = info.foreground_processes;
  if (!Array.isArray(foreground) || foreground.length !== 1) {
    return undefined;
  }
  const only = foreground[0] as Record<string, unknown> | null;
  if (typeof only !== "object" || only === null || only.pid !== info.shell_pid || typeof only.name !== "string") {
    return undefined;
  }
  return only.name;
}

export function foregroundShellVerdict(processInfo: unknown): "qualified" | "not-qualified" | "not-yet" {
  const shell = foregroundShellName(processInfo);
  if (shell === undefined) return "not-yet";
  // A login shell reports its name as -zsh or -bash.
  const name = shell.replace(/^-/u, "").split("/").pop()?.toLowerCase() ?? "";
  return QUALIFIED_SHELLS.has(name) ? "qualified" : "not-qualified";
}

function deadlineLeft(deadline: Deadline): boolean {
  return deadline.remainingMs() > POLL_MILLISECONDS;
}

type ListedWorkspace = Readonly<{ workspaceId: string; label: string; paneCount?: number }>;

type ListedJournalPane = Readonly<{ paneId: string; terminalId: string; workspaceId: string }>;

export type WorkspaceJournalRecord = Readonly<{
  label: string;
  workspaceId?: string;
  paneId?: string;
  terminalId?: string;
  closeFailures: number;
  closed?: true;
}>;

type RecoveryVerdict =
  | Readonly<{ kind: "close"; workspaceId: string; paneCount?: number }>
  | Readonly<{ kind: "drop" }>
  | Readonly<{ kind: "renamed"; workspaceId: string }>
  | Readonly<{ kind: "ambiguous"; count: number }>;

/**
 * A recorded id is closed only while it still carries the exact label; a missing id falls back
 * to the label, closed only when exactly one workspace carries it.
 */
function recoveryVerdict(
  record: Pick<WorkspaceJournalRecord, "label" | "workspaceId">,
  listed: readonly ListedWorkspace[],
): RecoveryVerdict {
  const byId = record.workspaceId === undefined
    ? undefined
    : listed.find((workspace) => workspace.workspaceId === record.workspaceId);
  if (byId !== undefined) {
    if (byId.label === record.label) {
      return {
        kind: "close",
        workspaceId: byId.workspaceId,
        ...(byId.paneCount === undefined ? {} : { paneCount: byId.paneCount }),
      };
    }
    return { kind: "renamed", workspaceId: byId.workspaceId };
  }
  const matching = listed.filter((workspace) => workspace.label === record.label);
  const [only] = matching;
  // An empty match forgets the record; a create that herdr completes after this list is outside the threat model.
  if (only === undefined) {
    return { kind: "drop" };
  }
  if (matching.length === 1) {
    return {
      kind: "close",
      workspaceId: only.workspaceId,
      ...(only.paneCount === undefined ? {} : { paneCount: only.paneCount }),
    };
  }
  return { kind: "ambiguous", count: matching.length };
}

/**
 * Ours: exactly one pane, exact recorded label (checked by recoveryVerdict), and at least one
 * recorded paneId or terminalId fits; a record without pane/terminal IDs never closes a workspace.
 */
function isOwnedJournalWorkspace(
  record: Pick<WorkspaceJournalRecord, "paneId" | "terminalId">,
  panes: readonly ListedJournalPane[],
  paneCount?: number,
): boolean {
  if ((paneCount !== undefined && paneCount !== 1) || panes.length !== 1) {
    return false;
  }
  const [onlyPane] = panes;
  if (onlyPane === undefined) {
    return false;
  }
  const paneMatches = record.paneId !== undefined && onlyPane.paneId === record.paneId;
  const terminalMatches = record.terminalId !== undefined && onlyPane.terminalId === record.terminalId;
  return paneMatches || terminalMatches;
}

export type WorkspaceJournalRecoveryOptions<TRecord extends WorkspaceJournalRecord> = Readonly<{
  records: readonly TRecord[];
  call: (method: string, params: Readonly<Record<string, unknown>>, expectedResultType: string) => Promise<Readonly<Record<string, unknown>>>;
  checkForeignPanes: boolean;
  isStopped?: (error: unknown) => boolean;
  onDiagnostic: (message: string, error?: unknown) => void;
  onDropped: (record: TRecord) => void;
  onRenamed?: (record: TRecord, workspaceId: string) => void;
  onClosed: (record: TRecord) => void;
  onCloseFailed: (record: TRecord, error: unknown) => void;
  onForeignPane?: (record: TRecord, workspaceId: string) => void;
  subject: string;
}>;

function isRecoveryStopped(error: unknown, isStopped?: (error: unknown) => boolean): boolean {
  return error instanceof ProbeStopped || isStopped?.(error) === true;
}

async function listWorkspaces(
  call: WorkspaceJournalRecoveryOptions<WorkspaceJournalRecord>["call"],
): Promise<readonly ListedWorkspace[]> {
  const result = await call("workspace.list", {}, "workspace_list");
  if (!Array.isArray(result.workspaces)) {
    throw new HerdrDaemonClientError("malformed-response", "workspace.list had no workspaces");
  }
  return result.workspaces.map((workspace): ListedWorkspace => {
    const entry = recordOf(workspace);
    const paneCount = typeof entry.pane_count === "number" ? entry.pane_count : undefined;
    return {
      workspaceId: stringOf(entry, "workspace_id"),
      label: typeof entry.label === "string" ? entry.label : "",
      ...(paneCount === undefined ? {} : { paneCount }),
    };
  });
}

async function listPanes(
  call: WorkspaceJournalRecoveryOptions<WorkspaceJournalRecord>["call"],
): Promise<readonly ListedJournalPane[]> {
  const result = await call("pane.list", {}, "pane_list");
  if (!Array.isArray(result.panes)) {
    throw new HerdrDaemonClientError("malformed-response", "pane.list had no panes");
  }
  return result.panes.map((pane): ListedJournalPane => {
    const entry = recordOf(pane);
    return {
      paneId: stringOf(entry, "pane_id"),
      terminalId: stringOf(entry, "terminal_id"),
      workspaceId: stringOf(entry, "workspace_id"),
    };
  });
}

function handleNonCloseVerdict<TRecord extends WorkspaceJournalRecord>(
  verdict: RecoveryVerdict,
  record: TRecord,
  options: WorkspaceJournalRecoveryOptions<TRecord>,
): boolean {
  if (verdict.kind === "drop") {
    options.onDropped(record);
    return true;
  }
  if (verdict.kind === "renamed") {
    const onRenamed = options.onRenamed ?? options.onDropped;
    onRenamed(record, verdict.workspaceId);
    return true;
  }
  if (verdict.kind === "ambiguous") {
    options.onDiagnostic(`${options.subject}: ${verdict.count} workspaces carry ${record.label}; closed none`);
    return true;
  }
  return false;
}

async function confirmOwnedBeforeClose<TRecord extends WorkspaceJournalRecord>(
  record: TRecord,
  options: WorkspaceJournalRecoveryOptions<TRecord>,
): Promise<string | undefined> {
  let freshWorkspaces: readonly ListedWorkspace[];
  let freshPanes: readonly ListedJournalPane[];
  try {
    freshWorkspaces = await listWorkspaces(options.call);
    freshPanes = await listPanes(options.call);
  } catch (error: unknown) {
    if (isRecoveryStopped(error, options.isStopped)) {
      throw error;
    }
    options.onDiagnostic(`${options.subject}: pre-close list failed for ${record.label}; left open`, error);
    return undefined;
  }
  const freshVerdict = recoveryVerdict(record, freshWorkspaces);
  if (handleNonCloseVerdict(freshVerdict, record, options) || freshVerdict.kind !== "close") {
    return undefined;
  }
  const workspacePanes = freshPanes.filter((pane) => pane.workspaceId === freshVerdict.workspaceId);
  if (!isOwnedJournalWorkspace(record, workspacePanes, freshVerdict.paneCount)) {
    if (record.paneId === undefined && record.terminalId === undefined) {
      options.onDiagnostic(`${options.subject}: workspace ${freshVerdict.workspaceId} (${record.label}) has no recorded pane or terminal id; left open`);
    }
    options.onForeignPane?.(record, freshVerdict.workspaceId);
    return undefined;
  }
  return freshVerdict.workspaceId;
}

/** Shared journal recovery for EnvironmentProbe and agent tests; re-reads panes right before each close. */
export async function recoverWorkspaceJournal<TRecord extends WorkspaceJournalRecord>(
  options: WorkspaceJournalRecoveryOptions<TRecord>,
): Promise<void> {
  if (options.records.length === 0) {
    return;
  }
  let listed: readonly ListedWorkspace[];
  try {
    listed = await listWorkspaces(options.call);
  } catch (error: unknown) {
    if (isRecoveryStopped(error, options.isStopped)) {
      throw error;
    }
    options.onDiagnostic(`${options.subject}: workspace list failed; kept ${options.records.length} recorded workspace(s)`, error);
    return;
  }
  for (const record of options.records) {
    const verdict = recoveryVerdict(record, listed);
    if (handleNonCloseVerdict(verdict, record, options) || verdict.kind !== "close") {
      continue;
    }
    const targetWorkspaceId = options.checkForeignPanes
      ? await confirmOwnedBeforeClose(record, options)
      : verdict.workspaceId;
    if (targetWorkspaceId === undefined) {
      continue;
    }
    try {
      await options.call("workspace.close", { workspace_id: targetWorkspaceId }, "ok");
      options.onClosed(record);
    } catch (error: unknown) {
      if (isRecoveryStopped(error, options.isStopped)) {
        throw error;
      }
      options.onCloseFailed(record, error);
    }
  }
}

function recordOf(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new HerdrDaemonClientError("malformed-response", "herdr answered the environment probe with a non-object");
  }
  return value as Record<string, unknown>;
}

function stringOf(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new HerdrDaemonClientError("malformed-response", `herdr answered the environment probe without ${key}`);
  }
  return value;
}

/**
 * Whether ANTHROPIC_API_KEY is set in a fresh pane of this machine's herdr server, in the home
 * directory. Runs at the first daemon generation, hourly, and on a later generation change at most
 * every 10 minutes; one run at a time, advisory only, and never through the executor's admission.
 */
export class EnvironmentProbe {
  private readonly options: EnvironmentProbeOptions;
  private readonly clock: MonotonicClock;
  private readonly timer: UplinkTimer;
  private readonly pause: (milliseconds: number) => Promise<void>;
  private readonly newNonce: () => string;
  private generation: number | undefined;
  private started = false;
  private halted = false;
  private running: Promise<void> | undefined;
  private rerunRequested = false;
  private hourlyHandle: unknown;
  private latest: Observation | undefined;
  private lastRunStartedAt: number | undefined;
  private runCount = 0;
  private windowsRun: AbortController | undefined;
  private sweepRun: AbortController | undefined;
  private windowsSweepGeneration: number | undefined;

  public constructor(options: EnvironmentProbeOptions) {
    this.options = options;
    this.clock = options.clock ?? monotonicNowMs;
    this.timer = options.timer ?? systemTimer;
    this.pause = options.pause ?? (async (milliseconds) => {
      await new Promise<void>((resolve) => {
        this.timer.setTimeout(resolve, milliseconds);
      });
    });
    this.newNonce = options.newNonce ?? (() => randomBytes(16).toString("hex"));
  }

  /** Probe runs begun so far, for tests that count triggers. */
  public get runsStarted(): number {
    return this.runCount;
  }

  /** Resolves once no probe run is in flight. */
  public async settled(): Promise<void> {
    while (this.running !== undefined) {
      await this.running;
    }
  }

  public current(): LaunchEnvironment {
    if (this.options.platform === "win32") {
      return { anthropicApiKey: { status: "could-not-check", reason: "not-qualified" } };
    }
    const latest = this.latest;
    if (latest === undefined) {
      return { anthropicApiKey: { status: "could-not-check", reason: "probe-pending" } };
    }
    return {
      anthropicApiKey: latest.outcome.status === "could-not-check" ? latest.outcome : { status: latest.outcome.status },
      observedAgeMilliseconds: Math.max(0, Math.round(this.clock() - latest.observedAtMilliseconds)),
    };
  }

  public codexContext(): PaneCodexContext | undefined {
    const latest = this.latest;
    return latest !== undefined && latest.generation === this.generation && latest.outcome.status !== "could-not-check"
      && this.clock() - latest.observedAtMilliseconds <= ENV_PROBE_INTERVAL_MILLISECONDS ? latest.outcome.codex : undefined;
  }

  /** A probe now, as when a pane-resolved CLI path vanished. */
  public refreshSoon(): void {
    if (this.started) this.trigger();
  }

  public start(): void {
    if (this.started || (this.options.platform === "win32" && this.options.windowsHarness === undefined)) {
      return;
    }
    this.started = true;
    this.halted = false;
    this.armHourly();
    if (this.generation !== undefined) {
      this.trigger();
    }
  }

  /** Stops scheduling and ends an in-flight run before its next herdr call. */
  public stop(): void {
    this.started = false;
    this.halted = true;
    this.rerunRequested = false;
    this.windowsSweepGeneration = undefined;
    this.windowsRun?.abort();
    this.sweepRun?.abort();
    if (this.hourlyHandle !== undefined) {
      this.timer.clearTimeout(this.hourlyHandle);
      this.hourlyHandle = undefined;
    }
  }

  /**
   * A reconnect changes the generation as much as a new daemon does, so the last result is kept
   * with its age, and a new generation starts a probe only 10 minutes after the last one began.
   */
  public generationChanged(generation: number | undefined): void {
    const unchanged = generation === this.generation;
    this.generation = generation;
    if (!unchanged) {
      this.windowsRun?.abort();
      this.sweepRun?.abort();
    }
    if (!this.started || generation === undefined || unchanged) {
      return;
    }
    const lastStart = this.lastRunStartedAt;
    if (lastStart !== undefined) {
      const delay = ENV_PROBE_RECONNECT_MIN_MILLISECONDS - (this.clock() - lastStart);
      if (delay > 0) {
        if (this.options.codexProbeDirectory !== undefined) this.armHourly(delay);
        if (this.options.windowsHarness !== undefined) {
          this.windowsSweepGeneration = generation;
          this.trigger();
        }
        return;
      }
    }
    if (this.options.codexProbeDirectory !== undefined) this.armHourly();
    this.trigger();
  }

  private armHourly(delay = ENV_PROBE_INTERVAL_MILLISECONDS): void {
    if (this.hourlyHandle !== undefined) this.timer.clearTimeout(this.hourlyHandle);
    this.hourlyHandle = this.timer.setTimeout(() => {
      this.hourlyHandle = undefined;
      if (!this.started) {
        return;
      }
      this.armHourly();
      this.trigger();
    }, delay);
  }

  private trigger(): void {
    if (this.running !== undefined) {
      this.rerunRequested = true;
      return;
    }
    this.running = this.runUntilSettled();
  }

  private async runUntilSettled(): Promise<void> {
    try {
      do {
        this.rerunRequested = false;
        const generation = this.generation;
        if (!this.started || generation === undefined) {
          break;
        }
        if (generation === this.windowsSweepGeneration) {
          this.windowsSweepGeneration = undefined;
          await this.recover(generation, Deadline.after(this.options.windowsHarness?.workMs ?? ENV_PROBE_WORK_MILLISECONDS, this.clock));
          await this.runPostProbeSweep(generation);
        } else {
          await this.runOnce(generation);
        }
      } while (this.rerunRequested && this.started);
    } catch (error: unknown) {
      this.options.onDiagnostic(`environment probe: run failed: ${error instanceof Error ? error.name : "unknown error"}`);
    } finally {
      this.running = undefined;
    }
  }

  /** Visible for tests: one complete probe on the given generation. */
  public async runOnce(generation: number): Promise<void> {
    this.runCount += 1;
    const startedAt = this.clock();
    // Counted whether or not its result is kept, so reconnects during a run cannot chain new ones.
    this.lastRunStartedAt = startedAt;
    const windows = this.options.windowsHarness;
    const work = Deadline.at(startedAt + (windows?.workMs ?? ENV_PROBE_WORK_MILLISECONDS), this.clock);
    const closeBy = Deadline.at(startedAt + (windows?.closeMs ?? ENV_PROBE_CLOSE_MILLISECONDS), this.clock);
    let outcome: ProbeOutcome;
    try {
      outcome = await this.probe(generation, work, closeBy);
    } catch (error: unknown) {
      if (error instanceof ProbeStopped) {
        return;
      }
      throw error;
    }
    if (this.generation !== generation) {
      return;
    }
    this.latest = { outcome, observedAtMilliseconds: this.clock(), generation };
    await this.runPostProbeSweep(generation);
  }

  private async runPostProbeSweep(generation: number): Promise<void> {
    if (this.options.onAfterProbe === undefined || this.halted || this.generation !== generation) {
      return;
    }
    const controller = new AbortController();
    this.sweepRun = controller;
    const sweepDeadline = Deadline.after(
      this.options.windowsHarness?.workMs ?? ENV_PROBE_WORK_MILLISECONDS,
      this.clock,
    );
    const sweepDaemon: EnvironmentProbeDaemon = {
      request: (method, params, expectedResultType, callOptions) =>
        this.call(method, params, expectedResultType, callOptions.expectedGeneration, callOptions.deadline, controller.signal),
    };
    try {
      await this.options.onAfterProbe(sweepDaemon, generation, sweepDeadline);
    } catch (error: unknown) {
      if (error instanceof ProbeStopped) {
        return;
      }
      this.options.onDiagnostic(`environment probe: post-probe sweep failed: ${error instanceof Error ? error.name : "unknown error"}`);
    } finally {
      if (this.sweepRun === controller) {
        this.sweepRun = undefined;
      }
    }
  }

  private async probe(generation: number, work: Deadline, closeBy: Deadline): Promise<ProbeOutcome> {
    await this.recover(generation, work);
    const nonce = this.newNonce();
    const records = this.load();
    records.push({ nonce, closeFailures: 0 });
    if (!this.save(records)) {
      return { status: "could-not-check", reason: "workspace-failed" };
    }
    let workspaceId: string;
    let paneId: string;
    try {
      const created = await this.call("workspace.create", {
        cwd: this.options.codexProbeDirectory ?? this.options.homeDirectory,
        label: envProbeLabel(nonce),
        focus: false,
        ...(this.options.platform === "win32" ? {} : { env: { HISTORY_IGNORE: HISTORY_PATTERN, HISTIGNORE: HISTORY_PATTERN } }),
      }, "workspace_created", generation, work);
      workspaceId = stringOf(recordOf(created.workspace), "workspace_id");
      paneId = stringOf(recordOf(created.root_pane), "pane_id");
    } catch (error: unknown) {
      // The create may have landed, so its nonce stays recorded for the next sweep to find.
      return this.failedStep(error, "workspace-failed");
    }
    this.update((record) => record.nonce === nonce, (record) => ({ ...record, workspaceId }));
    if (this.options.platform === "win32") {
      try {
        await this.observeWindows(paneId, nonce, generation, work);
      } catch (error: unknown) {
        const outcome = this.failedStep(error, "no-frame");
        if (outcome.status === "could-not-check") this.options.onDiagnostic(`Windows harness probe: ${outcome.reason}`);
      } finally {
        await this.closeRecorded(nonce, workspaceId, generation, closeBy);
      }
      return { status: "could-not-check", reason: "not-qualified" };
    }
    const harness = this.options.paneHarness !== undefined && this.options.codexProbeDirectory !== undefined
      ? mkdtempSync(join(tmpdir(), "cairn-pane-harness-")) : undefined;
    let outcome: ProbeOutcome;
    try {
      try {
        outcome = await this.observe(paneId, nonce, generation, work, harness);
      } catch (error: unknown) {
        outcome = this.failedStep(error, "no-frame");
      }
      await this.closeRecorded(nonce, workspaceId, generation, closeBy);
      if (harness !== undefined) this.options.paneHarness?.collect(harness);
    } finally {
      if (harness !== undefined) rmSync(harness, { recursive: true, force: true });
    }
    return outcome;
  }

  private failedStep(error: unknown, fallback: LaunchEnvironmentUncheckedReason): ProbeOutcome {
    if (error instanceof ProbeStopped) {
      throw error;
    }
    if (error instanceof ProbeStepFailed) {
      return { status: "could-not-check", reason: error.reason };
    }
    if (error instanceof HerdrDaemonClientError && error.kind === "deadline-exceeded") {
      return { status: "could-not-check", reason: "probe-timeout" };
    }
    return { status: "could-not-check", reason: fallback };
  }

  private async observeWindows(paneId: string, nonce: string, generation: number, work: Deadline): Promise<void> {
    const harness = this.options.windowsHarness;
    if (harness === undefined) throw new ProbeStepFailed("not-qualified");
    const controller = new AbortController();
    this.windowsRun = controller;
    try {
      await harness.observe({
        root: dirname(this.options.statePath), nonce, signal: controller.signal, work,
        clock: this.clock, timer: this.timer,
        foregroundShell: async () => {
          const info = await this.call("pane.process_info", { pane_id: paneId }, "pane_process_info", generation, work);
          return foregroundShellName(info.process_info);
        },
        send: async text => {
          await this.call("pane.send_input", { pane_id: paneId, text, keys: ["Enter"] }, "ok", generation, work);
        },
        read: async () => {
          const pane = await this.call("pane.read", { pane_id: paneId, source: "recent", lines: READ_LINES, format: "text" },
            "pane_read", generation, work);
          const text = recordOf(pane.read).text;
          return typeof text === "string" ? text : undefined;
        },
        pause: () => this.waitWithin(work, "no-frame"),
      });
    } finally {
      this.windowsRun = undefined;
    }
  }

  private async observe(paneId: string, nonce: string, generation: number, work: Deadline, harness?: string): Promise<ProbeOutcome> {
    for (;;) {
      const info = await this.call("pane.process_info", { pane_id: paneId }, "pane_process_info", generation, work);
      const verdict = foregroundShellVerdict(info.process_info);
      if (verdict === "qualified") {
        break;
      }
      if (verdict === "not-qualified") {
        throw new ProbeStepFailed("shell-not-qualified");
      }
      await this.waitWithin(work, "shell-not-qualified");
    }
    await this.call("pane.send_input", {
      pane_id: paneId,
      text: this.probeCommandText(nonce, harness),
      keys: ["Enter"],
    }, "ok", generation, work);
    for (;;) {
      const read = await this.call("pane.read", {
        pane_id: paneId,
        source: "recent",
        lines: READ_LINES,
        format: "text",
      }, "pane_read", generation, work);
      // The pane text is searched only for the frame; it is never logged, kept or attached to an error.
      const text = recordOf(read.read).text;
      const status = typeof text === "string" ? readEnvProbeFrame(text, nonce) : undefined;
      if (status !== undefined && typeof text === "string") {
        // Alternates run after the frame; past the deadline they stay not checked.
        while (harness !== undefined && this.options.paneHarness?.done(harness) === false && deadlineLeft(work)) await this.pause(POLL_MILLISECONDS);
        const codex = readPaneCodexContext(text, nonce);
        return { status, ...(codex === undefined ? {} : { codex }) };
      }
      await this.waitWithin(work, "no-frame");
    }
  }

  private probeCommandText(nonce: string, harness: string | undefined): string {
    return (harness === undefined ? "" : `${this.options.paneHarness?.command(harness) ?? ":"}; `)
      + envProbeCommandLine(this.options.nodePath, this.options.helperPath, nonce)
      + (this.options.codexProbeDirectory === undefined ? "" : ' "$(command -v codex)" "$(command -v claude)"')
      + (harness === undefined ? "" : ` ${quoteForPosixShell(harness)}`);
  }

  private async waitWithin(deadline: Deadline, reason: LaunchEnvironmentUncheckedReason): Promise<void> {
    if (deadline.remainingMs() <= POLL_MILLISECONDS) {
      throw new ProbeStepFailed(reason);
    }
    await this.pause(POLL_MILLISECONDS);
    if (deadline.expired()) {
      throw new ProbeStepFailed(reason);
    }
  }

  /** Every call is bounded by the probe's own deadline and pinned to the probe's generation. */
  private async call(
    method: string,
    params: Readonly<Record<string, unknown>>,
    expectedResultType: string,
    generation: number,
    deadline: Deadline,
    signal?: AbortSignal,
  ): Promise<Readonly<Record<string, unknown>>> {
    if (this.halted || signal?.aborted === true) {
      throw new ProbeStopped();
    }
    if (deadline.expired()) {
      throw new HerdrDaemonClientError("deadline-exceeded", `environment probe ${method} had no time left`);
    }
    let handle: unknown;
    let onAbort: (() => void) | undefined;
    const expiry = new Promise<never>((_resolve, reject) => {
      handle = this.timer.setTimeout(() => {
        reject(new HerdrDaemonClientError("deadline-exceeded", `environment probe ${method} passed its deadline`));
      }, Math.max(0, Math.ceil(deadline.remainingMs())));
      if (signal !== undefined) {
        onAbort = () => {
          reject(new ProbeStopped());
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
    try {
      return await Promise.race([
        this.options.daemon.request(method, params, expectedResultType, { deadline, expectedGeneration: generation }),
        expiry,
      ]);
    } finally {
      this.timer.clearTimeout(handle);
      if (signal !== undefined && onAbort !== undefined) {
        signal.removeEventListener("abort", onAbort);
      }
    }
  }

  private async closeRecorded(nonce: string, workspaceId: string, generation: number, closeBy: Deadline): Promise<void> {
    try {
      await this.call("workspace.close", { workspace_id: workspaceId }, "ok", generation, closeBy);
      this.rememberClose(nonce);
    } catch (error: unknown) {
      if (error instanceof ProbeStopped) {
        return;
      }
      this.noteCloseFailure(nonce, error);
    }
  }

  private rememberClose(nonce: string): void {
    if (this.options.platform !== "win32") {
      this.update(record => record.nonce === nonce, () => undefined);
      return;
    }
    // A restored workspace can get a different id, so keep the exact label across generations.
    const records = this.load().filter(record => record.nonce !== nonce);
    this.save([...records, { nonce, closeFailures: 0, closed: true }]);
  }

  // A close refused for a generation mismatch never ran, so it does not count toward the drop.
  private noteCloseFailure(nonce: string, error: unknown): void {
    if (error instanceof HerdrDaemonGenerationError) {
      return;
    }
    this.update((record) => record.nonce === nonce, (record) => {
      const closeFailures = record.closeFailures + 1;
      if (closeFailures >= ENV_PROBE_MAX_CLOSE_FAILURES) {
        this.options.onDiagnostic(`environment probe: gave up closing probe workspace ${envProbeLabel(record.nonce)} after ${closeFailures} failures; it is left open`);
        return undefined;
      }
      this.options.onDiagnostic(`environment probe: could not close probe workspace ${envProbeLabel(record.nonce)}; kept for the next sweep`);
      return { ...record, closeFailures };
    });
  }

  /** Closes only workspaces this machine recorded, matched by id and exact nonce label. */
  private async recover(generation: number, work: Deadline): Promise<void> {
    await recoverWorkspaceJournal({
      records: this.load().map((record) => ({ ...record, label: envProbeLabel(record.nonce) })),
      call: (method, params, expected) => this.call(method, params, expected, generation, work),
      checkForeignPanes: false,
      onDiagnostic: (message) => {
        this.options.onDiagnostic(message);
      },
      onDropped: (record) => {
        if (!record.closed) {
          this.update((kept) => kept.nonce === record.nonce, () => undefined);
        }
      },
      onClosed: (record) => {
        this.rememberClose(record.nonce);
      },
      onCloseFailed: (record, error) => {
        this.noteCloseFailure(record.nonce, error);
      },
      subject: "environment probe",
    });
  }

  private load(): ProbeRecord[] {
    let text: string;
    try {
      text = readFileSync(this.options.statePath, "utf8");
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.options.onDiagnostic(`environment probe: could not read ${this.options.statePath}`);
      }
      return [];
    }
    try {
      const parsed = JSON.parse(text) as { probes?: unknown };
      if (!Array.isArray(parsed.probes)) {
        throw new TypeError("no probes list");
      }
      return parsed.probes.flatMap((entry: unknown): ProbeRecord[] => {
        const record = entry as Record<string, unknown> | null;
        if (typeof record?.nonce !== "string" || !/^[0-9a-f]{32}$/u.test(record.nonce)) {
          return [];
        }
        const closeFailures = typeof record.closeFailures === "number" ? record.closeFailures : 0;
        return [{
          nonce: record.nonce,
          ...(typeof record.workspaceId === "string" ? { workspaceId: record.workspaceId } : {}),
          ...(record.closed === true ? { closed: true as const } : {}),
          closeFailures,
        }];
      });
    } catch {
      this.options.onDiagnostic(`environment probe: ${this.options.statePath} is unreadable; its workspaces are left alone`);
      return [];
    }
  }

  private save(records: readonly ProbeRecord[]): boolean {
    const temporary = `${this.options.statePath}.tmp`;
    try {
      writeFileSync(temporary, `${JSON.stringify({ probes: records })}\n`, { mode: 0o600 });
      renameSync(temporary, this.options.statePath);
      return true;
    } catch {
      this.options.onDiagnostic(`environment probe: could not write ${this.options.statePath}`);
      return false;
    }
  }

  private update(matches: (record: ProbeRecord) => boolean, change: (record: ProbeRecord) => ProbeRecord | undefined): void {
    const next = this.load().flatMap((record) => {
      if (!matches(record)) {
        return [record];
      }
      const changed = change(record);
      return changed === undefined ? [] : [changed];
    });
    this.save(next);
  }
}
