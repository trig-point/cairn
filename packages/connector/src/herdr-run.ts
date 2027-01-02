import type { GeminiWaitingReason, RESTARTING_REASON, SWITCH_OPEN_REASON, WAITING_REASON } from "@cairn/contract";
import type { GEMINI_GATEWAY_REFUSALS, MUSE_GATEWAY_REFUSALS, MUSE_UNCHECKED_REFUSALS, geminiModelUnlistedCause, RawAgentSnapshot } from "@cairn/contract/fleet";
import type { ListedPane } from "@cairn/herdr-client";

import type { AgentIdentityRecord } from "./agent-identities.ts";

export type GeminiSentence = (typeof GEMINI_GATEWAY_REFUSALS)[keyof typeof GEMINI_GATEWAY_REFUSALS]
  | ReturnType<typeof geminiModelUnlistedCause>;

export type MuseSentence = (typeof MUSE_GATEWAY_REFUSALS)[keyof typeof MUSE_GATEWAY_REFUSALS]
  | typeof MUSE_UNCHECKED_REFUSALS.resume;

export type RestartReason =
  | typeof RESTARTING_REASON | typeof WAITING_REASON | "no pane" | "folder gone" | "another folder" | "another session"
  | "held by two panes" | "no name or settings recorded" | "bypass not allowed" | "no login route"
  | "pinned profile" | "started but not seen" | "not supported yet" | "no saved conversation for its folder"
  | "running elsewhere" | "waiting for you" | "another Codex version" | "paid key" | `paid key ${string}` | "Grok account" | "start refused"
  | "terminal not ready, start it in a new pane"
  | typeof SWITCH_OPEN_REASON | "switch stopped" | GeminiWaitingReason | GeminiSentence | MuseSentence;

/** No reason until a pass has looked at it. */
export type MissingAgent = Readonly<{ reason?: RestartReason; switchOpen?: true }>;

/** The terminal that sat in a missing agent's last pane in the run's first list, and that terminal's latest pane ID. */
type Home = { readonly terminalId: string; paneId: string };

/** What one Herdr run has shown. It outlasts the connections that begin and end within the run. */
export class HerdrRun {
  /** The agents that are not back, fixed when the run is first seen; undefined until then. */
  public missing: Map<string, MissingAgent> | undefined;
  /** For each dismissed agent, the terminals that only listed its old session. */
  public readonly dismissed = new Map<string, Set<string>>();
  public since = "";
  private readonly homes = new Map<string, Home>();
  private panes = new Set<string>();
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

  /** The pane that holds a missing agent's home terminal, under whatever ID it has now. */
  public pane(cairnAgentId: string, panes: readonly ListedPane[]): ListedPane | undefined {
    const terminalId = this.homes.get(cairnAgentId)?.terminalId;
    return panes.find((pane) => pane.terminalId === terminalId);
  }

  /** A pane ID can move or be reused, so a missing agent holds only its home terminal. */
  public holds({ cairnAgentId, lastBoundPaneId }: AgentIdentityRecord, pane: ListedPane): boolean {
    return this.missing?.has(cairnAgentId) === true
      ? this.homes.get(cairnAgentId)?.terminalId === pane.terminalId : lastBoundPaneId === pane.paneId;
  }

  /** Herdr keeps every pane it restores, so one the run listed whose terminal and ID are both gone was closed. */
  public closed({ cairnAgentId, lastBoundPaneId }: AgentIdentityRecord, panes: readonly ListedPane[]): boolean {
    const home = this.homes.get(cairnAgentId);
    if (home !== undefined) return !panes.some((pane) => pane.terminalId === home.terminalId || pane.paneId === home.paneId);
    return this.missing?.has(cairnAgentId) !== true && lastBoundPaneId !== undefined && this.panes.has(lastBoundPaneId)
      && !panes.some((pane) => pane.paneId === lastBoundPaneId);
  }

  /** It is back, dismissed, or its record is gone. A closed one keeps its home, so later lists still read it as closed. */
  public forget(cairnAgentId: string): void {
    this.missing?.delete(cairnAgentId);
    this.homes.delete(cairnAgentId);
  }

  /** `records` as stored before this list's own writes, which can move an agent onto a listed terminal. */
  public observe(generation: number, panes: readonly ListedPane[], records: readonly AgentIdentityRecord[] | undefined,
    agents: readonly RawAgentSnapshot[]): void {
    // A restart gives every terminal a new ID, so a new connection that lists an old one is the same run.
    if (generation !== this.generation && !panes.some((pane) => this.terminals.has(pane.terminalId))) {
      this.panes = new Set();
      this.terminals = new Set();
      this.missing = undefined;
      this.homes.clear();
      this.dismissed.clear();
      this.since = this.wallClock().toISOString();
    }
    this.generation = generation;
    for (const pane of panes) {
      this.panes.add(pane.paneId);
      this.terminals.add(pane.terminalId);
    }
    for (const home of this.homes.values()) {
      home.paneId = panes.find((pane) => pane.terminalId === home.terminalId)?.paneId ?? home.paneId;
    }
    for (const terminals of this.dismissed.values()) {
      for (const terminalId of terminals) if (!agents.some((agent) => agent.terminal_id === terminalId)) terminals.delete(terminalId);
    }
    if (records !== undefined && this.missing === undefined) this.fixMissing(panes, records);
  }

  private fixMissing(panes: readonly ListedPane[], records: readonly AgentIdentityRecord[]): void {
    this.missing = new Map();
    // Herdr 0.9.5 restores every pane before it answers, so a home can only come from this first list.
    for (const { cairnAgentId, attached, lastBoundPaneId, lastBoundTerminalId, switch: saved } of records) {
      // An open switch holds its own home, for an agent that no mark names.
      const open = saved !== undefined && saved.state !== "closed" ? saved.home : undefined;
      const terminal = open?.terminalId ?? (attached === undefined ? undefined : lastBoundTerminalId);
      if (terminal === undefined || panes.some((pane) => pane.terminalId === terminal)) continue;
      const pane = panes.find((candidate) => candidate.paneId === (open?.paneId ?? lastBoundPaneId));
      if (pane !== undefined) this.homes.set(cairnAgentId, { terminalId: pane.terminalId, paneId: pane.paneId });
      if (attached !== undefined) this.missing.set(cairnAgentId, {});
    }
  }
}
