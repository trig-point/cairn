import type { RawAgentSnapshot, RawFeedEvent } from "@cairn/contract/fleet";

import type { AgentIdentityStoreRead, ProcessIdentity } from "./agent-identities.ts";
import { hasReadableLaunch, listedTuple, type ProcessReading } from "./agent-identity-binder.ts";
import { agentProcessId } from "./launch-readback.ts";

export type ProcessReadBounds = Readonly<{ timeoutMs: number; signal?: AbortSignal | undefined }>;

export type AgentProcessReaderOptions = Readonly<{
  /** The daemon's `pane.process_info` result for one pane. */
  readProcessInfo: (paneId: string) => Promise<unknown>;
  /** The process's start time, or undefined when it has gone or cannot be read. */
  readStartedAtMs: (pid: number, bounds?: ProcessReadBounds) => Promise<number | undefined>;
  onDiagnostic?: (message: string, error?: unknown) => void;
}>;

/**
 * Reads the agent process on each launch terminal: one read per list, at most one in flight per
 * terminal. The next list uses the reading, so a /clear (same process) tells from a replacement
 * (another process) for the Bypass mark and for session rotation. A failed read leaves no reading.
 */
export class AgentProcessReader {
  readonly #options: AgentProcessReaderOptions;
  #feed = { readings: new Map<string, ProcessReading>(), pending: new Set<string>() };

  public constructor(options: AgentProcessReaderOptions) {
    this.#options = options;
  }

  public observe(event: RawFeedEvent, store: AgentIdentityStoreRead, herdrSession: string, museRead = false): void {
    if (event.event !== "agent.list") {
      return;
    }
    const terminals = new Set(store.kind === "ok"
      ? store.records.flatMap((record) => (
        hasReadableLaunch(record, herdrSession, museRead) && record.launchTerminalId !== undefined ? [record.launchTerminalId] : []
      ))
      : []);
    const listed = new Set<string>();
    for (const agent of event.agents) {
      if (!terminals.has(agent.terminal_id)) {
        continue;
      }
      listed.add(agent.terminal_id);
      if (!this.#feed.pending.has(agent.terminal_id)) {
        this.#read(agent);
      }
    }
    for (const terminalId of this.#feed.readings.keys()) {
      if (!listed.has(terminalId)) {
        this.#feed.readings.delete(terminalId);
      }
    }
  }

  public resetFeed(): void {
    // In-flight reads keep the cache of the subscription that started them.
    this.#feed = { readings: new Map(), pending: new Set() };
  }

  public readingFor(terminalId: string): ProcessReading | undefined {
    return this.#feed.readings.get(terminalId);
  }

  #read(agent: RawAgentSnapshot): void {
    const terminalId = agent.terminal_id;
    const listedSession = listedTuple(agent)?.value;
    const { readings, pending } = this.#feed;
    pending.add(terminalId);
    void this.readProcess(agent.pane_id).then(
      (identity) => {
        if (identity === undefined) {
          readings.delete(terminalId);
        } else {
          readings.set(terminalId, { process: identity, listedSession });
        }
      },
      (error: unknown) => {
        readings.delete(terminalId);
        this.#options.onDiagnostic?.(`pane.process_info ${agent.pane_id} failed; the Bypass mark falls back to the launch session and no session rotation is followed`, error);
      },
    ).finally(() => {
      pending.delete(terminalId);
    });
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
