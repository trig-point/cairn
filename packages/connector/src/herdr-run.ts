import type { ListedPane } from "@cairn/herdr-client";

/** What one Herdr run has shown. It outlasts the connections that begin and end within the run. */
export class HerdrRun {
  /** The panes this run has listed: one that is no longer listed was closed. */
  public panes = new Set<string>();
  /** The agents found not back, with the last reason for each. */
  public readonly missed = new Map<string, string>();
  public since = "";
  private terminals = new Set<string>();
  private generation: number | undefined;
  private readonly wallClock: () => Date;

  public constructor(wallClock: () => Date = () => new Date()) {
    this.wallClock = wallClock;
  }

  public observe(generation: number, panes: readonly ListedPane[]): void {
    // A restart gives every terminal a new ID, so a new connection that lists an old one is the same run.
    if (generation !== this.generation && !panes.some((pane) => this.terminals.has(pane.terminalId))) {
      this.panes = new Set();
      this.terminals = new Set();
      this.missed.clear();
      this.since = this.wallClock().toISOString();
    }
    this.generation = generation;
    for (const pane of panes) {
      this.panes.add(pane.paneId);
      this.terminals.add(pane.terminalId);
    }
  }
}
