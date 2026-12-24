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
  /** The agents that are not back, fixed when the run is first seen; undefined until then. */
  public missing: Map<string, MissingAgent> | undefined;
  private panes = new Set<string>();
  private terminals = new Set<string>();
  /** Agents whose pane the first list lacked, by the terminal they had then. A later pane with that ID is another one. */
  private readonly unrestored = new Map<string, string>();
  private generation: number | undefined;
  /** This connection's lists have been seen and the missing agents fixed. */
  public decided(generation: number): boolean {
    return this.generation === generation && this.missing !== undefined;
  }

  /** A Herdr restart keeps every pane it brings back, so the agent's own pane, listed and now gone, was closed. */
  public closed({ cairnAgentId, lastBoundPaneId, lastBoundTerminalId }: AgentIdentityRecord, panes: readonly ListedPane[]): boolean {
    return lastBoundPaneId !== undefined && this.panes.has(lastBoundPaneId) && this.unrestored.get(cairnAgentId) !== lastBoundTerminalId
      && !panes.some((pane) => pane.paneId === lastBoundPaneId || pane.terminalId === lastBoundTerminalId);
  }

  /** `records` as stored before this list's own writes, which can move an agent onto a listed terminal. */
  public observe(generation: number, panes: readonly ListedPane[],
    records: readonly AgentIdentityRecord[] | undefined): void {
    // A restart gives every terminal a new ID, so a new connection that lists an old one is the same run.
    if (generation !== this.generation && !panes.some((pane) => this.terminals.has(pane.terminalId))) {
      this.panes = new Set();
      this.terminals = new Set();
      this.missing = undefined;
      this.unrestored.clear();
    }
    this.generation = generation;
    for (const pane of panes) {
      this.panes.add(pane.paneId);
      this.terminals.add(pane.terminalId);
    }
    if (records === undefined) return;
    if (this.missing !== undefined) return;
    this.missing = new Map();
    for (const { cairnAgentId, attached, lastBoundPaneId, lastBoundTerminalId } of records) {
      if (attached === undefined || lastBoundTerminalId === undefined || panes.some((pane) => pane.terminalId === lastBoundTerminalId)) continue;
      const paneId = panes.find((pane) => pane.paneId === lastBoundPaneId)?.paneId;
      if (paneId === undefined) this.unrestored.set(cairnAgentId, lastBoundTerminalId);
      this.missing.set(cairnAgentId, { paneId });
    }
  }
}
