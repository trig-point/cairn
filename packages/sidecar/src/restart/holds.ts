export type RestartProcess = Readonly<{ pid: number; startedAtMs: number }>;
export type RestartAdmission = Readonly<{
  canWrite(): boolean;
  finish(): void;
}>;

type RunningSwitch = { sessionId: string };

/**
 * The switches running now, one per pane. Held in memory only: nothing brings an agent back from a
 * record, so a stored one could only keep refusing work after its switch had ended.
 */
export class RestartHolds {
  readonly #nodes = new Map<string, Map<string, RunningSwitch>>();

  public running(nodeId: string): boolean {
    return this.#nodes.has(nodeId);
  }

  /** A second agent on the conversation would corrupt it, so the session is held as the pane is. */
  public holds(nodeId: string, paneId: string | undefined, sessionId: string | undefined): boolean {
    return [...this.#nodes.get(nodeId) ?? []].some(([pane, running]) => pane === paneId || running.sessionId === sessionId);
  }

  public start(nodeId: string, target: Readonly<{ paneId: string; sessionId: string }>, canWrite: () => boolean): RestartAdmission | undefined {
    const { paneId, sessionId } = target;
    if (this.holds(nodeId, paneId, sessionId)) return undefined;
    const running: RunningSwitch = { sessionId };
    const panes = this.#nodes.get(nodeId) ?? new Map<string, RunningSwitch>();
    this.#nodes.set(nodeId, panes.set(paneId, running));
    return {
      canWrite,
      finish: () => {
        const current = this.#nodes.get(nodeId);
        if (current?.get(paneId) !== running) return;
        current.delete(paneId);
        if (current.size === 0) this.#nodes.delete(nodeId);
      },
    };
  }
}
