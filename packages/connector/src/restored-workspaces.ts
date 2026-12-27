import { MAX_PANE_RECENT_READ_LINES } from "@cairn/contract/fleet";
import { Deadline, HerdrDaemonResponseError, parseHerdrAgentListResponse, type DaemonRequestOptions, type ListedPane } from "@cairn/herdr-client";

import type { AgentIdentityRecord, AgentIdentityStoreRead } from "./agent-identities.ts";
import { classifyPaneCliShell } from "./pane-cli-probe.ts";
import type { ProcessTableRead, ProcessTableRow } from "./process-table.ts";

const FIRST_TEXT_FROM_MS = 30_000;
// A late first reading can mistake a command the operator ran for the restored prompt.
const FIRST_TEXT_UNTIL_MS = 45_000;
const CONFIRM_TEXT_UNTIL_MS = 120_000;
const CLOSE_FROM_MS = 10 * 60_000;
const CLOSE_UNTIL_MS = 60 * 60_000;
const SHELL_START_WINDOW_MS = 10_000;
const FIRST_TEXTS_PER_LIST = 10;
const SPAWN_LABEL = /^cairn-spawn [a-fA-F0-9]{32}$/u;

type Pane = ListedPane & Readonly<{ workspaceId: string }>;
type Candidate = Pane & Readonly<{ label: string }>;
type Baseline = Readonly<{ startedAtMs: number; text: string; ready: boolean }>;
type Read = (method: string, params: Record<string, unknown>, result: string, options?: DaemonRequestOptions) =>
  Promise<Readonly<Record<string, unknown>>>;

type CleanupPorts = Readonly<{
  clock: () => number;
  wallClock: () => number;
  windows: boolean;
  table: () => Promise<ProcessTableRead>;
  identities: () => Promise<AgentIdentityStoreRead>;
  session: string;
  hasAttempt: (paneId: string, generation: number) => boolean;
  log: (message: string, error?: unknown) => void;
}>;

class KeepPane extends Error {
  readonly retry: boolean;
  constructor(message: string, retry = false) {
    super(message);
    this.retry = retry;
  }
}

export class RestoredWorkspaces {
  private generation: number | undefined;
  private seenAtMs = 0;
  private serverStartedAtMs: number | undefined;
  private cursor = 0;
  private firstTextCursor = 0;
  private workspaceKey = "";
  private workspaces: readonly Workspace[] = [];
  private listError: string | undefined;
  private busy = false;
  private readonly baselines = new Map<string, Baseline>();
  private readonly kept = new Set<string>();
  private readonly decided = new Set<string>();
  private readonly uses = new Map<string, number>();
  private closing: string | undefined;

  private readonly ports: CleanupPorts;
  constructor(ports: CleanupPorts) {
    this.ports = ports;
  }

  isClosing(paneId: string): boolean {
    return this.closing === paneId;
  }

  hold(paneId: string): () => void {
    this.uses.set(paneId, (this.uses.get(paneId) ?? 0) + 1);
    return () => {
      const remaining = (this.uses.get(paneId) ?? 1) - 1;
      if (remaining === 0) this.uses.delete(paneId);
      else this.uses.set(paneId, remaining);
    };
  }

  async listed(generation: number, panes: readonly ListedPane[] | undefined, request: Read, current: () => boolean): Promise<void> {
    if (generation !== this.generation) {
      this.generation = generation;
      this.seenAtMs = this.ports.clock();
      this.serverStartedAtMs = undefined;
      this.workspaceKey = "";
      this.listError = undefined;
    }
    if (this.busy || !current() || panes === undefined || panes.some(pane => pane.workspaceId === undefined)) return;
    const listed = panes.filter((pane): pane is Pane => pane.workspaceId !== undefined && !this.decided.has(pane.terminalId));
    if (listed.length === 0) return;
    this.busy = true;
    try {
      const key = JSON.stringify(listed.map(pane => [pane.workspaceId, pane.paneId, pane.terminalId]));
      // Selection can use earlier labels because the close reads the workspace again.
      if (key !== this.workspaceKey) {
        const workspaces = await readWorkspaces(request);
        if (!current()) return;
        this.workspaces = workspaces;
        this.workspaceKey = key;
      }
      const labels = new Map(this.workspaces.filter(workspace => workspace.pane_count === 1 && SPAWN_LABEL.test(workspace.label))
        .map(workspace => [workspace.workspace_id, workspace.label]));
      const candidates = listed.flatMap(pane => {
        const label = labels.get(pane.workspaceId);
        return label === undefined ? [] : [{ ...pane, label }];
      });
      const now = this.ports.wallClock();
      const age = this.ports.clock() - this.seenAtMs;
      const due = candidates.filter(pane => this.due(pane, age, now));
      const candidate = due.length === 0 ? undefined : due[this.cursor++ % due.length];
      if (candidate !== undefined && current()) await this.close(candidate, generation, request, current);
      else await this.firstTexts(candidates, request, current);
    } catch (error) {
      const reason = error instanceof KeepPane ? error.message : "reading failed";
      if (this.listError !== reason) this.ports.log(`restored workspace list kept (${reason})`, error);
      this.listError = reason;
    } finally {
      this.busy = false;
    }
  }

  private due(pane: Pane, generationAge: number, now: number): boolean {
    if (pane.restoreError !== undefined) return generationAge >= CLOSE_FROM_MS;
    const saved = this.baselines.get(pane.terminalId);
    if (saved?.ready !== true) {
      const startedAtMs = saved?.startedAtMs ?? this.serverStartedAtMs;
      const deadline = saved === undefined ? FIRST_TEXT_UNTIL_MS : CONFIRM_TEXT_UNTIL_MS;
      if (generationAge > CONFIRM_TEXT_UNTIL_MS || (startedAtMs !== undefined && now - startedAtMs > deadline)) {
        this.finish(pane, "kept", saved === undefined ? "no first text" : "first text unconfirmed", false);
      }
      return false;
    }
    const age = now - saved.startedAtMs;
    if (age > CLOSE_UNTIL_MS) {
      this.finish(pane, "kept", "outside cleanup window", false);
      return false;
    }
    return age >= CLOSE_FROM_MS;
  }

  private async firstTexts(panes: readonly Pane[], request: Read, current: () => boolean): Promise<void> {
    if (this.ports.clock() - this.seenAtMs > CONFIRM_TEXT_UNTIL_MS) return;
    if (this.serverStartedAtMs !== undefined) {
      const age = this.ports.wallClock() - this.serverStartedAtMs;
      if (age < FIRST_TEXT_FROM_MS || age > CONFIRM_TEXT_UNTIL_MS) return;
    }
    const pending = panes.filter(pane => pane.restoreError === undefined && pane.agent === undefined
      && !this.decided.has(pane.terminalId) && this.baselines.get(pane.terminalId)?.ready !== true);
    if (pending.length === 0 || !current()) return;
    const table = await this.readTable();
    for (const pane of this.panesForTextRead(pending)) {
      if (!current() || await this.readPaneText(pane, request, current, table) === "stop") return;
    }
  }

  private panesForTextRead(pending: readonly Pane[]): Pane[] {
    const second = pending.filter(pane => this.baselines.has(pane.terminalId));
    const others = pending.filter(pane => !this.baselines.has(pane.terminalId));
    const start = others.length === 0 ? 0 : this.firstTextCursor % others.length;
    const batch = [...others.slice(start), ...others.slice(0, start), ...second].slice(0, FIRST_TEXTS_PER_LIST);
    this.firstTextCursor += Math.min(others.length, batch.length);
    return batch;
  }

  private async readPaneText(pane: Pane, request: Read, current: () => boolean,
    table: readonly ProcessTableRow[]): Promise<"stop" | void> {
    const first = this.baselines.get(pane.terminalId);
    const deadline = first === undefined ? FIRST_TEXT_UNTIL_MS : CONFIRM_TEXT_UNTIL_MS;
    if (this.serverStartedAtMs !== undefined && this.ports.wallClock() - this.serverStartedAtMs > deadline) return;
    try {
      const info = await readProcess(request, pane);
      if (info === undefined) return;
      if (!current()) return "stop";
      const { shell, server } = this.shellServer(info, table);
      const startedAtMs = server.startedAtMs;
      this.serverStartedAtMs ??= startedAtMs;
      const age = this.ports.wallClock() - startedAtMs;
      if (age < FIRST_TEXT_FROM_MS || age > CONFIRM_TEXT_UNTIL_MS) return "stop";
      if (age > deadline) return;
      this.checkIdleShell(info, table, shell, startedAtMs);
      const text = await readText(request, pane);
      if (!current() || this.ports.wallClock() - startedAtMs > deadline) return;
      this.recordText(pane, first, { startedAtMs, text, ready: false });
    } catch (error) {
      if (!(error instanceof KeepPane)) throw error;
      if (!error.retry && this.ports.wallClock() - (this.serverStartedAtMs ?? Infinity) >= FIRST_TEXT_FROM_MS) {
        this.finish(pane, "kept", error.message, false);
      }
    }
  }

  private recordText(pane: Pane, first: Baseline | undefined, reading: Baseline): void {
    if (first === undefined) this.baselines.set(pane.terminalId, reading);
    else if (first.startedAtMs !== reading.startedAtMs) this.finish(pane, "kept", "shell changed", false);
    else if (first.text !== reading.text) this.finish(pane, "kept", "text changed", false);
    else this.baselines.set(pane.terminalId, { ...first, ready: true });
  }

  private async close(pane: Candidate, generation: number, request: Read, current: () => boolean): Promise<void> {
    if (this.uses.has(pane.paneId)) {
      this.finish(pane, "kept", "start or resume running", false);
      return;
    }
    this.closing = pane.paneId;
    try {
      let reason: string | undefined;
      await request("pane.close", { pane_id: pane.paneId }, "ok", {
        deadline: Deadline.after(15_000, this.ports.clock),
        writeWithConnect: true,
        admission: { admit: () => ({ kind: current() && reason !== undefined ? "ok" : "busy" }) },
        beforeWrite: async () => { reason = await this.finalCheck(pane, generation, request); },
      });
      if (reason === undefined) throw new KeepPane("close unconfirmed", true);
      this.finish(pane, "closed", reason, false);
    } catch (error) {
      this.finish(pane, "kept", error instanceof KeepPane ? error.message : "reading or close failed",
        !(error instanceof KeepPane) || error.retry, error instanceof KeepPane ? undefined : error);
    } finally {
      this.closing = undefined;
    }
  }

  private async finalCheck(pane: Candidate, generation: number, request: Read): Promise<string> {
    await this.checkPane(pane, request);
    const store = await this.ports.identities();
    if (store.kind !== "ok") throw new KeepPane("identity store unreadable", true);
    for (const record of store.records) {
      if (record.herdrSession !== this.ports.session) continue;
      const hold = recordHold(record, pane);
      if (hold !== undefined) throw new KeepPane(hold);
    }
    if (this.ports.hasAttempt(pane.paneId, generation)) throw new KeepPane("start attempt");
    const info = await readProcess(request, pane);
    const table = await this.readTable();
    const workspace = (await readWorkspaces(request)).find(row => row.workspace_id === pane.workspaceId);
    if (workspace?.label !== pane.label || workspace.pane_count !== 1) throw new KeepPane("workspace changed");
    const agents = parseHerdrAgentListResponse({ result: { ...await request("agent.list", {}, "agent_list"), type: "agent_list" } });
    if (agents.some(agent => agent.pane_id === pane.paneId || agent.terminal_id === pane.terminalId)) throw new KeepPane("agent present");
    const dead = pane.restoreError !== undefined;
    const reason = dead ? this.checkDead(info) : await this.checkShell(pane, info, table, request);
    await this.checkPane(pane, request);
    return reason;
  }

  private async checkPane(pane: Pane, request: Read): Promise<void> {
    const fresh = (await request("pane.get", { pane_id: pane.paneId }, "pane_info")).pane as Record<string, unknown> | undefined;
    if (fresh?.pane_id !== pane.paneId || fresh.terminal_id !== pane.terminalId || fresh.workspace_id !== pane.workspaceId
      || fresh.restore_error !== pane.restoreError) throw new KeepPane("pane changed");
    if (fresh.agent != null) throw new KeepPane("agent present");
    if (pane.restoreError === undefined && fresh.focused !== false) throw new KeepPane(fresh.focused === true ? "pane focused" : "focus unreadable", true);
  }

  private checkDead(info: Record<string, unknown> | undefined): string {
    if (info !== undefined || this.ports.clock() - this.seenAtMs < CLOSE_FROM_MS) throw new KeepPane("process not confirmed dead");
    return "dead restored pane";
  }

  private async checkShell(pane: Pane, info: Record<string, unknown> | undefined,
    table: readonly ProcessTableRow[], request: Read): Promise<string> {
    const { shell, server } = this.shellServer(info, table);
    const startedAtMs = server.startedAtMs;
    this.checkIdleShell(info, table, shell, startedAtMs);
    const age = this.ports.wallClock() - startedAtMs;
    if (age < CLOSE_FROM_MS || age > CLOSE_UNTIL_MS) throw new KeepPane("outside cleanup window", age < CLOSE_FROM_MS);
    const baseline = this.baselines.get(pane.terminalId);
    if (baseline?.ready !== true || baseline.startedAtMs !== startedAtMs) throw new KeepPane("no first text");
    if (await readText(request, pane) !== baseline.text) throw new KeepPane("text changed");
    if (this.ports.wallClock() - startedAtMs > CLOSE_UNTIL_MS) throw new KeepPane("outside cleanup window");
    return "unchanged restored shell";
  }

  private async readTable() {
    const table = await this.ports.table();
    if (table.kind !== "ok" || table.rows.length === 0 || table.rows.some(row => row.pid === undefined || row.parentPid === undefined)) {
      throw new KeepPane("process table unreadable", true);
    }
    return table.rows;
  }

  private recognizesShell(name: string): boolean {
    return classifyPaneCliShell(this.ports.windows ? "win32" : "linux", name) !== undefined
      || (!this.ports.windows && /(?:^|\/)-?fish$/iu.test(name));
  }

  private shellServer(info: Record<string, unknown> | undefined, rows: readonly ProcessTableRow[]) {
    const pid = info?.shell_pid;
    if (typeof pid !== "number") throw new KeepPane("shell not alone in front");
    const shell = rows.find(row => row.pid === pid);
    if (shell?.kind !== "valid") throw new KeepPane("shell unreadable", true);
    const server = rows.find(row => row.pid === shell.parentPid);
    if (server?.kind !== "valid") throw new KeepPane("shell parent unreadable", true);
    if (!/^herdr(?:\.exe)?$/iu.test(server.basename)) throw new KeepPane("shell not restored");
    return { shell, server };
  }

  private checkIdleShell(info: Record<string, unknown> | undefined, rows: readonly ProcessTableRow[],
    shell: Extract<ProcessTableRow, { kind: "valid" }>, serverStartedAtMs: number): void {
    const pid = shell.pid;
    const front = info?.foreground_processes;
    const only = Array.isArray(front) && front.length === 1 ? front[0] as { pid?: unknown; name?: unknown } | null : undefined;
    if (only?.pid !== pid || typeof only.name !== "string" || !this.recognizesShell(only.name)
      || (!this.ports.windows && info?.foreground_process_group_id !== pid)) throw new KeepPane("shell not alone in front");
    if (!this.recognizesShell(shell.basename)) throw new KeepPane("unrecognized shell");
    if (rows.some(row => row.parentPid === pid)) throw new KeepPane("shell has a child");
    const gap = shell.startedAtMs - serverStartedAtMs;
    if (gap < 0 || gap > SHELL_START_WINDOW_MS) throw new KeepPane("shell not restored");
  }

  private finish(pane: Pane, outcome: "kept" | "closed", reason: string, retry: boolean, error?: unknown): void {
    if (!retry) {
      this.decided.add(pane.terminalId);
      this.baselines.delete(pane.terminalId);
    }
    if (outcome === "kept" && this.kept.has(pane.terminalId)) return;
    if (outcome === "kept") this.kept.add(pane.terminalId);
    this.ports.log(`restored workspace ${pane.paneId} ${outcome} (${reason})`, error);
  }
}

type Workspace = Readonly<{ workspace_id: string; label: string; pane_count: number }>;

async function readWorkspaces(request: Read): Promise<readonly Workspace[]> {
  const { workspaces } = await request("workspace.list", {}, "workspace_list");
  if (!Array.isArray(workspaces) || (workspaces as (Partial<Workspace> | null)[]).some(row => typeof row?.workspace_id !== "string"
    || typeof row.label !== "string" || !Number.isInteger(row.pane_count))) throw new KeepPane("workspace list unreadable", true);
  return workspaces as Workspace[];
}

function recordHold(record: AgentIdentityRecord, pane: Pane): string | undefined {
  const { switch: saved, attached, lastBoundPaneId, lastBoundTerminalId, launchPaneId, launchTerminalId, agentKind } = record;
  const bound = lastBoundPaneId === pane.paneId || launchPaneId === pane.paneId
    || lastBoundTerminalId === pane.terminalId || launchTerminalId === pane.terminalId;
  if (saved !== undefined && (saved.home.paneId === pane.paneId || saved.home.terminalId === pane.terminalId
    || (saved.state !== "closed" && bound))) return "saved permission switch";
  if (attached !== undefined && bound) return "restore mark";
  return agentKind === "muse" && launchPaneId === pane.paneId ? "Muse launch pane" : undefined;
}

async function readProcess(request: Read, pane: Pane): Promise<Record<string, unknown> | undefined> {
  try {
    const { process_info: info } = await request("pane.process_info", { pane_id: pane.paneId }, "pane_process_info");
    if (typeof info !== "object" || info === null || Array.isArray(info)) throw new KeepPane("process info unreadable", true);
    return info as Record<string, unknown>;
  } catch (error) {
    if (error instanceof HerdrDaemonResponseError && error.daemonError.code === "pane_not_found") return undefined;
    throw error;
  }
}

async function readText(request: Read, pane: Pane): Promise<string> {
  const { read } = await request("pane.read", { pane_id: pane.paneId, source: "recent_unwrapped",
    lines: MAX_PANE_RECENT_READ_LINES, format: "text" }, "pane_read");
  const text = (read as { text?: unknown } | undefined)?.text;
  if (typeof text !== "string" || text.trim() === "") throw new KeepPane("text unreadable");
  return text;
}
