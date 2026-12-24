import type { RawAgentSnapshot } from "@cairn/contract/fleet";
import type { ListedPane } from "@cairn/herdr-client";

import type { AgentIdentityRecord } from "./agent-identities.ts";

export type RestartReason =
  | "restarting" | "waiting" | "no pane" | "folder gone" | "another folder" | "another session"
  | "held by two panes" | "no name or settings recorded" | "bypass not allowed" | "no login route"
  | "pinned profile" | "started but not seen" | "not supported yet" | "no saved conversation" | "start refused";

/** No reason until a pass has looked at it. */
export type MissingAgent = Readonly<{ paneId: string | undefined; reason?: RestartReason }>;

/** What one Herdr run has shown. It outlasts the connections that begin and end within the run. */
export class HerdrRun {
  /** The panes this run has listed: one that is no longer listed was closed. */
  public panes = new Set<string>();
  /** The agents that are not back, fixed when the run is first seen; undefined until then. */
  public missing: Map<string, MissingAgent> | undefined;
  /** For each dismissed agent, the terminals that only listed its old session. */
  public readonly dismissed = new Map<string, Set<string>>();
  public since = "";
  private terminals = new Set<string>();
  private generation: number | undefined;
  private readonly wallClock: () => Date;

  public constructor(wallClock: () => Date = () => new Date()) {
    this.wallClock = wallClock;
  }

  /** This connection's lists have been seen and the missing agents fixed. */
  public decided(generation: number): boolean {
    return this.generation === generation && this.missing !== undefined;
  }

  /** `records` as stored before this list's own writes, which can move an agent onto a listed terminal. */
  public observe(generation: number, panes: readonly ListedPane[], agents: readonly RawAgentSnapshot[],
    records: readonly AgentIdentityRecord[] | undefined): void {
    // A restart gives every terminal a new ID, so a new connection that lists an old one is the same run.
    if (generation !== this.generation && !panes.some((pane) => this.terminals.has(pane.terminalId))) {
      this.panes = new Set();
      this.terminals = new Set();
      this.missing = undefined;
      this.dismissed.clear();
      this.since = this.wallClock().toISOString();
    }
    this.generation = generation;
    for (const pane of panes) {
      this.panes.add(pane.paneId);
      this.terminals.add(pane.terminalId);
    }
    for (const terminals of this.dismissed.values()) {
      for (const terminalId of terminals) if (!agents.some((agent) => agent.terminal_id === terminalId)) terminals.delete(terminalId);
    }
    if (records === undefined) return;
    this.missing ??= new Map(records.flatMap((record) => record.attached === undefined || record.lastBoundTerminalId === undefined
      || panes.some((pane) => pane.terminalId === record.lastBoundTerminalId) ? []
      : [[record.cairnAgentId, { paneId: panes.find((pane) => pane.paneId === record.lastBoundPaneId)?.paneId }] as const]));
  }
}
