import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, posix, resolve, win32 } from "node:path";
import { Deadline, HerdrDaemonGenerationError, isInsideRoot } from "@cairn/herdr-client";
import { recoverWorkspaceJournal, recordOf, stringOf, type EnvironmentProbeDaemon } from "../environment-probe.ts";

export const AGENT_TEST_LABEL_PREFIX = "cairn-agent-test-";
const MAX_CLOSE_FAILURES = 3;

export type AgentTestJournalRecord = Readonly<{
  runId: string;
  runDir: string;
  workspaceId?: string;
  paneId?: string;
  terminalId?: string;
  closeFailures: number;
}>;

export type AgentTestRecordedIds = Readonly<{
  workspaceIds: ReadonlySet<string>;
  paneIds: ReadonlySet<string>;
  terminalIds: ReadonlySet<string>;
}>;

export function agentTestLabel(runId: string): string {
  return `${AGENT_TEST_LABEL_PREFIX}${runId}`;
}

export function agentTestJournalPath(stateRoot: string): string {
  return resolve(stateRoot, "agent-tests", "journal.json");
}

export function agentTestRunsRoot(stateRoot: string): string {
  return resolve(stateRoot, "agent-tests", "runs");
}

/** True only when candidate is strictly inside runsRoot and not runsRoot itself. */
export function isInsideAgentTestRunsRoot(runsRoot: string, candidate: string, platform: NodeJS.Platform = process.platform): boolean {
  const pathImpl = platform === "win32" ? win32 : posix;
  if (runsRoot.trim() === "" || candidate.trim() === "" || !pathImpl.isAbsolute(runsRoot) || !pathImpl.isAbsolute(candidate)) return false;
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
  if (!isInsideAgentTestRunsRoot(runsRoot, runDir)) return refuse(`folder outside runs root: ${runDir}`);
  try {
    if (lstatSync(runDir).isSymbolicLink()) return refuse(`symlinked run folder: ${runDir}`);
    const realDir = realpathSync(runDir);
    if (!isInsideAgentTestRunsRoot(realpathSync(runsRoot), realDir)) return refuse(`resolved folder outside runs root: ${realDir}`);
    rmSync(realDir, { recursive: true, force: true });
    return "removed";
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "removed";
    onDiagnostic?.(`agent test journal: could not remove run folder ${runDir}`, error);
    return "failed";
  }
}

function readAgentTestJournalState(journalPath: string, onDiagnostic?: (message: string, error?: unknown) => void): Readonly<{ kind: "ok"; records: AgentTestJournalRecord[] }> | Readonly<{ kind: "unreadable" }> {
  try {
    const parsed = JSON.parse(readFileSync(journalPath, "utf8")) as { runs?: unknown };
    if (!Array.isArray(parsed.runs)) throw new TypeError("missing runs list");
    return {
      kind: "ok",
      records: parsed.runs.flatMap((entry: unknown): AgentTestJournalRecord[] => {
        const record = entry as Record<string, unknown> | null;
        if (typeof record?.runId !== "string" || record.runId.length === 0 || typeof record.runDir !== "string" || record.runDir.length === 0) return [];
        return [{
          runId: record.runId,
          runDir: record.runDir,
          ...(typeof record.workspaceId === "string" && record.workspaceId.length > 0 ? { workspaceId: record.workspaceId } : {}),
          ...(typeof record.paneId === "string" && record.paneId.length > 0 ? { paneId: record.paneId } : {}),
          ...(typeof record.terminalId === "string" && record.terminalId.length > 0 ? { terminalId: record.terminalId } : {}),
          closeFailures: typeof record.closeFailures === "number" ? record.closeFailures : 0,
        }];
      }),
    };
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "ok", records: [] };
    onDiagnostic?.(`agent test journal: could not read ${journalPath}`, error);
    return { kind: "unreadable" };
  }
}

export function readAgentTestJournal(journalPath: string, onDiagnostic?: (message: string, error?: unknown) => void): AgentTestJournalRecord[] {
  const state = readAgentTestJournalState(journalPath, onDiagnostic);
  return state.kind === "ok" ? state.records : [];
}

export function readAgentTestRecordedIds(journalPath: string, onDiagnostic?: (message: string, error?: unknown) => void): AgentTestRecordedIds {
  const workspaceIds = new Set<string>();
  const paneIds = new Set<string>();
  const terminalIds = new Set<string>();
  for (const record of readAgentTestJournal(journalPath, onDiagnostic)) {
    if (record.workspaceId !== undefined) workspaceIds.add(record.workspaceId);
    if (record.paneId !== undefined) paneIds.add(record.paneId);
    if (record.terminalId !== undefined) terminalIds.add(record.terminalId);
  }
  return { workspaceIds, paneIds, terminalIds };
}

/** Durable journal for agent-test terminals and run folders, sharing EnvironmentProbe's recovery. */
export class AgentTestJournal {
  public readonly journalPath: string;
  public readonly runsRoot: string;
  private readonly onDiagnostic: (message: string, error?: unknown) => void;
  private readonly removeDir: typeof removeAgentTestRunDir;
  private readonly activeRuns = new Set<string>();

  public constructor(options: Readonly<{ stateRoot: string; onDiagnostic?: (message: string, error?: unknown) => void; removeDir?: typeof removeAgentTestRunDir }>) {
    this.journalPath = agentTestJournalPath(options.stateRoot);
    this.runsRoot = agentTestRunsRoot(options.stateRoot);
    this.onDiagnostic = options.onDiagnostic ?? (() => undefined);
    this.removeDir = options.removeDir ?? removeAgentTestRunDir;
  }

  public read(): AgentTestJournalRecord[] {
    return readAgentTestJournal(this.journalPath, this.onDiagnostic);
  }

  public recordBeforeOpen(runId: string, runDir: string): void {
    if (runId.trim() === "") throw new Error("Agent test runId must be non-empty");
    if (!isInsideAgentTestRunsRoot(this.runsRoot, runDir)) throw new Error(`Agent test runDir must stay inside ${this.runsRoot}`);
    const state = readAgentTestJournalState(this.journalPath, this.onDiagnostic);
    if (state.kind === "unreadable" && !this.quarantineUnreadable()) {
      throw new Error(`Agent test journal at ${this.journalPath} is unreadable and could not be set aside`);
    }
    const records = (state.kind === "ok" ? state.records : []).filter((record) => record.runId !== runId);
    records.push({ runId, runDir, closeFailures: 0 });
    if (!this.save(records)) throw new Error(`Agent test journal at ${this.journalPath} could not be written`);
    this.activeRuns.add(runId);
  }

  public recordOpened(runId: string, terminal: Readonly<{ workspaceId: string; paneId: string; terminalId: string }>): void {
    this.update(runId, (record) => ({ ...record, ...terminal }));
  }

  public async openTerminal(
    daemon: EnvironmentProbeDaemon,
    options: Readonly<{ runId: string; runDir: string; cwd: string; env?: Readonly<Record<string, string>>; generation: number; deadline: Deadline }>,
  ): Promise<Readonly<{ workspaceId: string; paneId: string; terminalId: string }>> {
    await this.recover(daemon, options.generation, options.deadline);
    this.recordBeforeOpen(options.runId, options.runDir);
    try {
      const created = await daemon.request("workspace.create", {
        cwd: options.cwd, label: agentTestLabel(options.runId), focus: false,
        ...(options.env === undefined ? {} : { env: options.env }),
      }, "workspace_created", { deadline: options.deadline, expectedGeneration: options.generation });
      const rootPane = recordOf(created.root_pane);
      const terminal = { workspaceId: stringOf(recordOf(created.workspace), "workspace_id"), paneId: stringOf(rootPane, "pane_id"), terminalId: stringOf(rootPane, "terminal_id") };
      this.recordOpened(options.runId, terminal);
      return terminal;
    } catch (error: unknown) {
      this.activeRuns.delete(options.runId);
      throw error;
    }
  }

  public async recover(daemon: EnvironmentProbeDaemon, generation: number, deadline: Deadline, onlyRunId?: string): Promise<void> {
    if (onlyRunId !== undefined) this.activeRuns.delete(onlyRunId);
    const state = readAgentTestJournalState(this.journalPath, this.onDiagnostic);
    if (state.kind !== "ok") return;
    const records = state.records
      .filter((record) => onlyRunId === undefined ? !this.activeRuns.has(record.runId) : record.runId === onlyRunId)
      .map((record) => ({ ...record, label: agentTestLabel(record.runId) }));
    const finish = (record: AgentTestJournalRecord & Readonly<{ label: string }>) => {
      if (this.removeDir(this.runsRoot, record.runDir, this.onDiagnostic) === "failed") {
        this.recordFailure(record.runId, `removing folder ${record.runDir} for ${record.label}`);
        return;
      }
      this.update(record.runId, () => undefined);
    };
    await recoverWorkspaceJournal({
      records,
      call: (method, params, expected) => daemon.request(method, params, expected, { deadline, expectedGeneration: generation }),
      checkForeignPanes: true,
      onDiagnostic: this.onDiagnostic,
      onDropped: finish,
      onClosed: finish,
      onForeignPane: (record, workspaceId) => {
        this.onDiagnostic(`agent test journal: workspace ${workspaceId} (${record.label}) holds a foreign pane; left open`);
        finish(record);
      },
      onCloseFailed: (record, error) => {
        if (error instanceof HerdrDaemonGenerationError) return;
        this.recordFailure(record.runId, `closing ${record.label}`, error, (kept) => {
          this.removeDir(this.runsRoot, kept.runDir, this.onDiagnostic);
        });
      },
      subject: "agent test journal",
    });
  }

  private recordFailure(runId: string, detail: string, error?: unknown, onGiveUp?: (record: AgentTestJournalRecord) => void): void {
    this.update(runId, (kept) => {
      const closeFailures = kept.closeFailures + 1;
      if (closeFailures >= MAX_CLOSE_FAILURES) {
        this.onDiagnostic(`agent test journal: gave up ${detail} after ${closeFailures} failures`, error);
        onGiveUp?.(kept);
        return undefined;
      }
      this.onDiagnostic(`agent test journal: failed ${detail}; kept for next sweep`, error);
      return { ...kept, closeFailures };
    });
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
    if (state.kind !== "ok") return;
    const next = state.records.flatMap((record) => {
      if (record.runId !== runId) return [record];
      const changed = change(record);
      return changed === undefined ? [] : [changed];
    });
    this.save(next);
  }
}
