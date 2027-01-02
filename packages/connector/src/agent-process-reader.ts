import type { RawAgentSnapshot, RawFeedEvent } from "@cairn/contract/fleet";
import { supportedAgentKindFor } from "@cairn/contract";
import { windowsCommandLineArguments } from "@cairn/host-service";

import type { AgentIdentityStoreRead, ProcessIdentity } from "./agent-identities.ts";
import { hasReadableLaunch, listedTuple, type ProcessReading } from "./agent-identity-binder.ts";
import { museInFront } from "./muse-foreground.ts";
import { agentProcessId, harnessArgv } from "./launch-readback.ts";
import { bypassLaunchFlags } from "./actions/bypass-launch-flags.ts";
import { paneProcessInfoFrom } from "./process-capture.ts";
import { WINDOWS_MUSE_RECHECK_MS, windowsMuseIdentity, type ProcessTableRow } from "./process-table-rows.ts";

function sameReading(left: ProcessReading | undefined, right: ProcessReading | undefined): boolean {
  if (left === undefined || right === undefined) return left === right;
  return left.process.pid === right.process.pid && left.process.startedAtMs === right.process.startedAtMs
    && left.bypassLaunch === right.bypassLaunch && left.listedSession === right.listedSession
    && left.argv?.length === right.argv?.length && (left.argv ?? []).every((value, index) => value === right.argv?.[index]);
}

export type ProcessReadBounds = Readonly<{ timeoutMs: number; signal?: AbortSignal | undefined }>;

export type AgentProcessReaderOptions = Readonly<{
  /** The daemon's `pane.process_info` result for one pane. */
  readProcessInfo: (paneId: string) => Promise<unknown>;
  /** The process's start time, or undefined when it has gone or cannot be read. */
  readStartedAtMs: (pid: number, bounds?: ProcessReadBounds) => Promise<number | undefined>;
  readWindowsMuseTable?: () => Promise<readonly ProcessTableRow[]>;
  onDiagnostic?: (message: string, error?: unknown) => void;
}>;

/**
 * Reads the agent process on each launch terminal: one read per list, at most one in flight per
 * terminal. The next list uses the reading, so a /clear (same process) tells from a replacement
 * (another process) for the Bypass mark and for session rotation.
 */
export class AgentProcessReader {
  readonly #options: AgentProcessReaderOptions;
  #feed = this.#newFeed();

  public constructor(options: AgentProcessReaderOptions) {
    this.#options = options;
  }

  public observe(event: RawFeedEvent, store: AgentIdentityStoreRead, herdrSession: string, museRead = false, refresh?: () => void): void {
    if (event.event !== "agent.list") {
      return;
    }
    const terminals = new Set(store.kind === "ok"
      ? store.records.flatMap((record) => (
        hasReadableLaunch(record, herdrSession, museRead) && record.launchTerminalId !== undefined ? [record.launchTerminalId] : []
      ))
      : []);
    const ends = new Set(store.kind === "ok" ? store.records.flatMap(record =>
      (museRead || record.agentKind !== "muse") && record.herdrSession === herdrSession && record.harnessEnd !== undefined ? [record.harnessEnd.target.terminalId] : []) : []);
    const listed = new Set<string>();
    const read = this.#observePass(refresh, ends, terminals);
    for (const agent of event.agents) {
      if (agent.agent !== "codex" && !terminals.has(agent.terminal_id) && !ends.has(agent.terminal_id)) {
        continue;
      }
      listed.add(agent.terminal_id);
      if (!this.#feed.pending.has(agent.terminal_id)) read(agent);
    }
    for (const terminalId of this.#feed.readings.keys()) {
      if (!listed.has(terminalId)) {
        this.#feed.readings.delete(terminalId);
      }
    }
    for (const terminalId of this.#feed.museChecks.keys()) if (!listed.has(terminalId)) this.#feed.museChecks.delete(terminalId);
    for (const terminalId of this.#feed.diagnosedMuseTerminals) if (!listed.has(terminalId)) this.#feed.diagnosedMuseTerminals.delete(terminalId);
  }

  #observePass(refresh: (() => void) | undefined, ends: ReadonlySet<string>, launches: ReadonlySet<string>): (agent: RawAgentSnapshot) => void {
    let windowsTable: Promise<readonly ProcessTableRow[]> | undefined;
    return agent => {
      const ended = ends.has(agent.terminal_id), launched = launches.has(agent.terminal_id);
      const readTable = supportedAgentKindFor(agent.agent) === "muse" ? this.#options.readWindowsMuseTable : undefined;
      if (readTable === undefined) this.#read(agent, ended, launched);
      else if (this.#museDue(agent)) this.#read(agent, ended, launched, () => windowsTable ??= readTable(), refresh);
    };
  }

  public resetFeed(): void {
    // In-flight reads keep the cache of the subscription that started them.
    this.#feed = this.#newFeed();
  }

  #newFeed() {
    return { readings: new Map<string, ProcessReading>(), pending: new Set<string>(),
      museChecks: new Map<string, { session: string | undefined; recheckAt: number }>(), diagnosedMuseTerminals: new Set<string>() };
  }

  #museDue(agent: RawAgentSnapshot): boolean {
    const session = listedTuple(agent)?.value;
    const last = this.#feed.museChecks.get(agent.terminal_id);
    const now = performance.now();
    if (last !== undefined && last.session === session && now < last.recheckAt) return false;
    this.#feed.museChecks.set(agent.terminal_id, { session, recheckAt: now + WINDOWS_MUSE_RECHECK_MS });
    return true;
  }

  public readingFor(terminalId: string): ProcessReading | undefined {
    return this.#feed.readings.get(terminalId);
  }

  #read(agent: RawAgentSnapshot, ended: boolean, launched: boolean, museTable?: () => Promise<readonly ProcessTableRow[]>, refresh?: () => void): void {
    const terminalId = agent.terminal_id;
    const listedSession = listedTuple(agent)?.value;
    const feed = this.#feed;
    const { readings, pending, diagnosedMuseTerminals, museChecks } = feed;
    const check = museTable === undefined ? undefined : museChecks.get(terminalId);
    pending.add(terminalId);
    const previous = readings.get(terminalId);
    const readLaunch = () => this.#readPaneProcess(agent.pane_id);
    const readAtMs = ended ? Date.now() : undefined;
    const read = museTable !== undefined ? this.#readWindowsMuse(agent.pane_id, museTable)
      : !ended ? readLaunch() : this.#readPaneProcess(agent.pane_id, supportedAgentKindFor(agent.agent));
    const readHeld = async (markedAt: number) => {
      const reading = await read;
      return reading === undefined ? (launched && museTable === undefined ? await readLaunch() : undefined) : { ...reading, readAtMs: markedAt };
    };
    const unread = () => {
      if (ended && launched && previous !== undefined && previous.listedSession === listedSession) {
        const { process, bypassLaunch } = previous;
        readings.set(terminalId, { process, listedSession, ...(bypassLaunch === undefined ? {} : { bypassLaunch }) });
      } else readings.delete(terminalId);
    };
    void (readAtMs === undefined ? read : readHeld(readAtMs)).then(
      (reading) => {
        if (check !== undefined && museChecks.get(terminalId) !== check) return;
        if (reading === undefined) {
          unread();
        } else {
          readings.set(terminalId, { ...reading, listedSession });
        }
      },
      (error: unknown) => {
        if (check !== undefined && museChecks.get(terminalId) !== check) return;
        unread();
        if (museTable !== undefined) {
          if (feed !== this.#feed || diagnosedMuseTerminals.has(terminalId)) return;
          diagnosedMuseTerminals.add(terminalId);
        }
        this.#options.onDiagnostic?.(`pane.process_info ${agent.pane_id} failed; the launch process could not be verified`, error);
      },
    ).finally(() => {
      pending.delete(terminalId);
      if (check === undefined || feed !== this.#feed || museChecks.get(terminalId) !== check) return;
      check.recheckAt = performance.now() + WINDOWS_MUSE_RECHECK_MS;
      if (!sameReading(previous, readings.get(terminalId))) refresh?.();
    });
  }

  async #readWindowsMuse(paneId: string, museTable: () => Promise<readonly ProcessTableRow[]>,
    readInfo = () => this.#options.readProcessInfo(paneId), bounds?: ProcessReadBounds) {
    const info = await readInfo();
    if (typeof info !== "object" || info === null) return undefined;
    const { shellPid } = paneProcessInfoFrom(info as Record<string, unknown>);
    if (shellPid === undefined) return undefined;
    const rows = await museTable();
    const candidate = windowsMuseIdentity(rows, shellPid);
    if (candidate?.kind !== "identified") return undefined;
    const birth = await this.readBirth(candidate.pid, bounds);
    if (birth?.startedAtMs !== candidate.startedAtMs) return undefined;
    const row = rows.find(row => row.pid === candidate.pid);
    const commandLine = row?.kind === "valid" ? row.commandLine : undefined;
    const argv = commandLine === undefined ? undefined : windowsCommandLineArguments(commandLine).slice(1);
    const flags = bypassLaunchFlags("muse");
    const bypassLaunch = argv !== undefined && flags !== undefined && flags.every(flag => argv.includes(flag));
    return { process: birth, bypassLaunch };
  }

  public async readHarnessProcess(paneId: string, kind: string | undefined,
    readInfo = () => this.#options.readProcessInfo(paneId), bounds?: ProcessReadBounds): Promise<ProcessIdentity | undefined> {
    const table = this.#options.readWindowsMuseTable;
    if (kind === "muse" && table !== undefined) return (await this.#readWindowsMuse(paneId, table, readInfo, bounds))?.process;
    const info = await readInfo();
    const { timeoutMs, signal } = bounds ?? {};
    const pid = kind === "muse" ? await museInFront(info, {
      ...(timeoutMs === undefined ? {} : { timeoutMs }), ...(signal === undefined ? {} : { signal }),
    }) : agentProcessId(info);
    return pid === undefined ? undefined : await this.readBirth(pid, bounds);
  }

  async #readPaneProcess(paneId: string, kind?: string): Promise<Readonly<{ process: ProcessIdentity; argv?: readonly string[] }> | undefined> {
    const info = await this.#options.readProcessInfo(paneId);
    const pid = kind === "muse" ? await museInFront(info, {}) : agentProcessId(info);
    const process = pid === undefined ? undefined : await this.readBirth(pid);
    if (process === undefined) return undefined;
    const argv = harnessArgv(info);
    return argv === undefined ? { process } : { process, argv };
  }

  public async readProcess(paneId: string): Promise<ProcessIdentity | undefined> {
    const pid = agentProcessId(await this.#options.readProcessInfo(paneId));
    return pid === undefined ? undefined : await this.readBirth(pid);
  }

  public async readBirth(pid: number, bounds?: ProcessReadBounds): Promise<ProcessIdentity | undefined> {
    const startedAtMs = await this.#options.readStartedAtMs(pid, bounds);
    return startedAtMs === undefined || !Number.isFinite(startedAtMs) ? undefined : { pid, startedAtMs };
  }
}
