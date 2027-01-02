import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, posix, resolve, win32 } from "node:path";
import { Deadline, HerdrDaemonClientError, HerdrDaemonGenerationError, isInsideRoot } from "@cairn/herdr-client";
import { recoverWorkspaceJournal, type EnvironmentProbeDaemon } from "../environment-probe.ts";

const AGENT_TEST_LABEL_PREFIX = "cairn-agent-test-";
const MAX_FOLDER_REMOVE_FAILURES = 3;
const PRE_OPEN_MISSES_TO_DROP = 2;

export type AgentTestJournalRecord = Readonly<{
  runId: string;
  label: string;
  runDir: string;
  workspaceId?: string;
  paneId?: string;
  terminalId?: string;
  closeFailures: number;
  missingSweeps: number;
}>;

function readCreatedTerminal(created: Readonly<Record<string, unknown>>): Readonly<{ workspaceId: string; paneId: string; terminalId: string }> {
  const workspace = created.workspace as Record<string, unknown> | null;
  const rootPane = created.root_pane as Record<string, unknown> | null;
  const workspaceId = workspace?.workspace_id;
  const paneId = rootPane?.pane_id;
  const terminalId = rootPane?.terminal_id;
  if (typeof workspaceId !== "string" || workspaceId.length === 0 || typeof paneId !== "string" || paneId.length === 0 || typeof terminalId !== "string" || terminalId.length === 0) {
    throw new HerdrDaemonClientError("malformed-response", "herdr answered workspace.create without workspace or pane ids");
  }
  return { workspaceId, paneId, terminalId };
}

/** True only when candidate is strictly inside runsRoot and not runsRoot itself. */
function isInsideAgentTestRunsRoot(runsRoot: string, candidate: string, platform: NodeJS.Platform = process.platform): boolean {
  const pathImpl = platform === "win32" ? win32 : posix;
  if (runsRoot.trim() === "" || candidate.trim() === "" || !pathImpl.isAbsolute(runsRoot) || !pathImpl.isAbsolute(candidate)) {
    return false;
  }
  const root = pathImpl.resolve(runsRoot).replace(/[\\/]+$/u, "");
  const target = pathImpl.resolve(candidate).replace(/[\\/]+$/u, "");
  const same = platform === "win32" ? root.toLowerCase() === target.toLowerCase() : root === target;
  return !same && isInsideRoot(root, target, platform);
}

export type RemoveRunDirOutcome = "removed" | "refused" | "failed";

/** Removes runDir only when both its lexical and resolved paths sit strictly inside runsRoot. */
export function removeAgentTestRunDir(runsRoot: string, runDir: string, onDiagnostic?: (message: string, error?: unknown) => void): RemoveRunDirOutcome {
  const refuse = (reason: string): RemoveRunDirOutcome => {
    onDiagnostic?.(`agent test journal: refused ${reason}`);
    return "refused";
  };
  if (!isInsideAgentTestRunsRoot(runsRoot, runDir)) {
    return refuse(`folder outside runs root: ${runDir}`);
  }
  try {
    if (lstatSync(runDir).isSymbolicLink()) {
      return refuse(`symlinked run folder: ${runDir}`);
    }
    const realDir = realpathSync(runDir);
    if (!isInsideAgentTestRunsRoot(realpathSync(runsRoot), realDir)) {
      return refuse(`resolved folder outside runs root: ${realDir}`);
    }
    rmSync(realDir, { recursive: true, force: true });
    return "removed";
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return "removed";
    }
    onDiagnostic?.(`agent test journal: could not remove run folder ${runDir}`, error);
    return "failed";
  }
}

function parseRecord(entry: unknown): AgentTestJournalRecord | undefined {
  const record = entry as Record<string, unknown> | null;
  if (typeof record?.runId !== "string" || record.runId.length === 0 || typeof record.runDir !== "string" || record.runDir.length === 0) {
    return undefined;
  }
  const label = typeof record.label === "string" && record.label.length > 0 ? record.label : `${AGENT_TEST_LABEL_PREFIX}${record.runId}`;
  return {
    runId: record.runId,
    label,
    runDir: record.runDir,
    ...(typeof record.workspaceId === "string" && record.workspaceId.length > 0 ? { workspaceId: record.workspaceId } : {}),
    ...(typeof record.paneId === "string" && record.paneId.length > 0 ? { paneId: record.paneId } : {}),
    ...(typeof record.terminalId === "string" && record.terminalId.length > 0 ? { terminalId: record.terminalId } : {}),
    closeFailures: typeof record.closeFailures === "number" ? record.closeFailures : 0,
    missingSweeps: typeof record.missingSweeps === "number" ? record.missingSweeps : 0,
  };
}

function readAgentTestJournalState(journalPath: string, onDiagnostic?: (message: string, error?: unknown) => void): Readonly<{ kind: "ok"; records: AgentTestJournalRecord[] }> | Readonly<{ kind: "unreadable" }> {
  try {
    const parsed = JSON.parse(readFileSync(journalPath, "utf8")) as { runs?: unknown };
    if (!Array.isArray(parsed.runs)) {
      throw new TypeError("missing runs list");
    }
    return {
      kind: "ok",
      records: parsed.runs.flatMap((entry: unknown): AgentTestJournalRecord[] => {
        const record = parseRecord(entry);
        return record === undefined ? [] : [record];
      }),
    };
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { kind: "ok", records: [] };
    }
    onDiagnostic?.(`agent test journal: could not read ${journalPath}`, error);
    return { kind: "unreadable" };
  }
}

/** Durable journal for agent-test terminals and run folders, sharing EnvironmentProbe's recovery. */
export class AgentTestJournal {
  public readonly journalPath: string;
  public readonly runsRoot: string;
  private readonly onDiagnostic: (message: string, error?: unknown) => void;
  private readonly removeDir: typeof removeAgentTestRunDir;
  private readonly newNonce: () => string;
  private readonly activeRuns = new Set<string>();

  public constructor(options: Readonly<{ stateRoot: string; onDiagnostic?: (message: string, error?: unknown) => void; removeDir?: typeof removeAgentTestRunDir; newNonce?: () => string }>) {
    this.journalPath = resolve(options.stateRoot, "agent-tests", "journal.json");
    this.runsRoot = resolve(options.stateRoot, "agent-tests", "runs");
    this.onDiagnostic = options.onDiagnostic ?? (() => undefined);
    this.removeDir = options.removeDir ?? removeAgentTestRunDir;
    this.newNonce = options.newNonce ?? (() => randomBytes(16).toString("hex"));
  }

  public read(): AgentTestJournalRecord[] {
    const state = readAgentTestJournalState(this.journalPath, this.onDiagnostic);
    return state.kind === "ok" ? state.records : [];
  }

  public recordBeforeOpen(runId: string, runDir: string): string {
    if (runId.trim() === "") {
      throw new Error("Agent test runId must be non-empty");
    }
    if (!isInsideAgentTestRunsRoot(this.runsRoot, runDir)) {
      throw new Error(`Agent test runDir must stay inside ${this.runsRoot}`);
    }
    const state = readAgentTestJournalState(this.journalPath, this.onDiagnostic);
    if (state.kind === "unreadable" && !this.quarantineUnreadable()) {
      throw new Error(`Agent test journal at ${this.journalPath} is unreadable and could not be set aside`);
    }
    const label = `${AGENT_TEST_LABEL_PREFIX}${runId}-${this.newNonce()}`;
    const records = (state.kind === "ok" ? state.records : []).filter((record) => record.runId !== runId);
    records.push({ runId, label, runDir, closeFailures: 0, missingSweeps: 0 });
    if (!this.save(records)) {
      throw new Error(`Agent test journal at ${this.journalPath} could not be written`);
    }
    this.activeRuns.add(runId);
    return label;
  }

  public recordOpened(runId: string, terminal: Readonly<{ workspaceId: string; paneId: string; terminalId: string }>): void {
    this.update(runId, (record) => ({ ...record, ...terminal, missingSweeps: 0 }));
  }

  public async openTerminal(
    daemon: EnvironmentProbeDaemon,
    options: Readonly<{ runId: string; runDir: string; cwd: string; env?: Readonly<Record<string, string>>; generation: number; deadline: Deadline }>,
  ): Promise<Readonly<{ workspaceId: string; paneId: string; terminalId: string }>> {
    await this.recover(daemon, options.generation, options.deadline);
    const label = this.recordBeforeOpen(options.runId, options.runDir);
    try {
      mkdirSync(options.runDir, { recursive: true, mode: 0o700 });
      const created = await daemon.request("workspace.create", {
        cwd: options.cwd,
        label,
        focus: false,
        ...(options.env === undefined ? {} : { env: options.env }),
      }, "workspace_created", { deadline: options.deadline, expectedGeneration: options.generation });
      const terminal = readCreatedTerminal(created);
      this.recordOpened(options.runId, terminal);
      return terminal;
    } catch (error: unknown) {
      this.activeRuns.delete(options.runId);
      throw error;
    }
  }

  public async recover(daemon: EnvironmentProbeDaemon, generation: number, deadline: Deadline, onlyRunId?: string): Promise<void> {
    if (onlyRunId !== undefined) {
      this.activeRuns.delete(onlyRunId);
    }
    const state = readAgentTestJournalState(this.journalPath, this.onDiagnostic);
    if (state.kind !== "ok") {
      return;
    }
    const records = state.records.filter((record) =>
      onlyRunId === undefined ? !this.activeRuns.has(record.runId) : record.runId === onlyRunId);
    await recoverWorkspaceJournal({
      records,
      call: (method, params, expected) => daemon.request(method, params, expected, { deadline, expectedGeneration: generation }),
      checkForeignPanes: true,
      onDiagnostic: this.onDiagnostic,
      onDropped: (record) => this.handleDropped(record),
      onRenamed: (record, workspaceId) => this.keepOpenTerminal(record.runId, `workspace ${workspaceId} (${record.label}) was renamed`),
      onClosed: (record) => this.finishConfirmedGone(record),
      onForeignPane: (record, workspaceId) => this.keepOpenTerminal(record.runId, `workspace ${workspaceId} (${record.label}) holds a foreign pane`),
      onCloseFailed: (record, error) => {
        if (error instanceof HerdrDaemonGenerationError) {
          return;
        }
        this.keepOpenTerminal(record.runId, `closing ${record.label} failed`, error, true);
      },
      subject: "agent test journal",
    });
  }

  private handleDropped(record: AgentTestJournalRecord): void {
    if (record.workspaceId === undefined && record.missingSweeps + 1 < PRE_OPEN_MISSES_TO_DROP) {
      const missingSweeps = record.missingSweeps + 1;
      this.update(record.runId, (kept) => ({ ...kept, missingSweeps }));
      this.onDiagnostic(`agent test journal: workspace for ${record.label} not seen (${missingSweeps}/${PRE_OPEN_MISSES_TO_DROP}); kept for next sweep`);
      return;
    }
    this.finishConfirmedGone(record);
  }

  private keepOpenTerminal(runId: string, reason: string, error?: unknown, countCloseFailure = false): void {
    this.update(runId, (kept) => ({
      ...kept,
      missingSweeps: 0,
      ...(countCloseFailure ? { closeFailures: kept.closeFailures + 1 } : {}),
    }));
    this.onDiagnostic(`agent test journal: ${reason}; kept record and folder for next sweep`, error);
  }

  private finishConfirmedGone(record: AgentTestJournalRecord): void {
    if (this.removeDir(this.runsRoot, record.runDir, this.onDiagnostic) === "failed") {
      this.update(record.runId, (kept) => {
        const closeFailures = kept.closeFailures + 1;
        if (closeFailures >= MAX_FOLDER_REMOVE_FAILURES) {
          this.onDiagnostic(`agent test journal: gave up removing folder ${kept.runDir} for ${kept.label} after ${closeFailures} failures`);
          return undefined;
        }
        this.onDiagnostic(`agent test journal: failed removing folder ${kept.runDir} for ${kept.label}; kept for next sweep`);
        return { ...kept, closeFailures };
      });
      return;
    }
    this.update(record.runId, () => undefined);
  }

  private quarantineUnreadable(): boolean {
    const backup = `${this.journalPath}.corrupt-${Date.now()}-${process.pid}`;
    try {
      renameSync(this.journalPath, backup);
      this.onDiagnostic(`agent test journal: set aside unreadable journal to ${backup}`);
      return true;
    } catch (error: unknown) {
      this.onDiagnostic(`agent test journal: could not set aside unreadable journal ${this.journalPath}`, error);
      return false;
    }
  }

  private save(records: readonly AgentTestJournalRecord[]): boolean {
    const temporary = `${this.journalPath}.${process.pid}.tmp`;
    try {
      mkdirSync(dirname(this.journalPath), { recursive: true, mode: 0o700 });
      writeFileSync(temporary, `${JSON.stringify({ runs: records })}\n`, { mode: 0o600 });
      renameSync(temporary, this.journalPath);
      return true;
    } catch (error: unknown) {
      this.onDiagnostic(`agent test journal: could not write ${this.journalPath}`, error);
      return false;
    }
  }

  private update(runId: string, change: (record: AgentTestJournalRecord) => AgentTestJournalRecord | undefined): void {
    const state = readAgentTestJournalState(this.journalPath, this.onDiagnostic);
    if (state.kind !== "ok") {
      return;
    }
    const next = state.records.flatMap((record) => {
      if (record.runId !== runId) {
        return [record];
      }
      const changed = change(record);
      return changed === undefined ? [] : [changed];
    });
    this.save(next);
  }
}
