import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { isProcessAlive } from "./claude-session-status.ts";
import type { HeldConversation } from "./gemini-lock.ts";
import { GeminiSessionSync, type GeminiForeground, type GeminiListedAgent } from "./gemini-session-sync.ts";
import { museFileAgrees, museRegistryFolder, readMuseHeld, type MuseProofOptions } from "./muse-proof.ts";

/** How long a conversation outlasts its vanished file: `/new` takes about 0.2 s to open the next one. */
const VANISHED_GRACE_MS = 500;

export interface MuseSessionReaderOptions extends MuseProofOptions {
  /** The pane's foreground muse-bin; undefined when the pane has none. Throws when it cannot be read. */
  readonly foreground: (paneId: string) => Promise<GeminiForeground | undefined>;
  /** Asks for a new list. */
  readonly refresh: () => void;
  readonly onDiagnostic: (message: string, error?: unknown) => void;
  readonly nowMs?: () => number;
  readonly isAlive?: (pid: number) => boolean;
  readonly later?: (milliseconds: number, work: () => void) => void;
}

/** Which conversation the Muse in each terminal holds. It reads only and reports nothing to Herdr. */
export class MuseSessionReader {
  private readonly options: MuseSessionReaderOptions;
  private readonly sync: GeminiSessionSync;
  private readonly panes = new Map<string, Readonly<{ paneId: string; pid: number }>>();
  /** When each process's file was first found gone. */
  private readonly vanished = new Map<number, number>();

  public constructor(options: MuseSessionReaderOptions) {
    this.options = options;
    const folder = museRegistryFolder(options);
    this.sync = new GeminiSessionSync({
      foreground: async (paneId) => {
        const pane = await options.foreground(paneId);
        if (pane !== undefined) this.panes.set(pane.terminalId, { paneId, pid: pane.pid });
        return pane;
      },
      readHeld: async (pids) => this.withGrace(await readMuseHeld(pids, options)),
      refresh: options.refresh,
      folderStamp: () => String(statSync(folder, { throwIfNoEntry: false })?.mtimeMs ?? 0),
      onDiagnostic: options.onDiagnostic,
    });
  }

  public observe(agents: readonly GeminiListedAgent[]): Promise<void> {
    return this.sync.observe(agents);
  }

  public statusChanged(paneId: string): void {
    this.sync.statusChanged(paneId);
  }

  public reset(): void {
    this.sync.reset();
    this.panes.clear();
    this.vanished.clear();
  }

  /**
   * The terminal's conversation, checked against its file without starting a program. Null is a Muse
   * that no longer holds it; undefined is a terminal not read yet. An unreadable file changes nothing.
   */
  public current(terminalId: string): string | null | undefined {
    const conversation = this.sync.holding(terminalId);
    const pane = this.panes.get(terminalId);
    if (typeof conversation !== "string" || pane === undefined) return conversation;
    if (!(this.options.isAlive ?? isProcessAlive)(pane.pid)) return this.gone(pane.paneId);
    try {
      const content = readFileSync(join(museRegistryFolder(this.options), `${conversation}.json`), "utf8");
      if (!museFileAgrees(content, conversation, pane.pid)) return this.gone(pane.paneId);
      this.vanished.delete(pane.pid);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.options.onDiagnostic("Muse conversation file not read.", error);
      } else if (!this.inGrace(pane)) {
        return this.gone(pane.paneId);
      }
    }
    return conversation;
  }

  private gone(paneId: string): null {
    this.sync.statusChanged(paneId);
    return null;
  }

  /** Starting the grace asks for one new reading at once, and for a list when it ends. */
  private inGrace({ paneId, pid }: Readonly<{ paneId: string; pid: number }>): boolean {
    const now = (this.options.nowMs ?? (() => performance.now()))();
    const since = this.vanished.get(pid);
    if (since !== undefined) return now - since < VANISHED_GRACE_MS;
    this.vanished.set(pid, now);
    this.sync.statusChanged(paneId);
    this.options.refresh();
    const later = this.options.later ?? ((milliseconds: number, work: () => void) => { setTimeout(work, milliseconds).unref(); });
    later(VANISHED_GRACE_MS, this.options.refresh);
    return true;
  }

  /** A reading taken between two files must not end a conversation that is still in its grace. */
  private withGrace(read: ReadonlyMap<number, HeldConversation>): ReadonlyMap<number, HeldConversation> {
    return new Map([...read].map(([pid, held]) => {
      const entry = [...this.panes].find(([, pane]) => pane.pid === pid);
      const before = entry === undefined ? undefined : this.sync.holding(entry[0]);
      if (held !== "none" || entry === undefined || typeof before !== "string") {
        if (typeof held !== "string") this.vanished.delete(pid);
        return [pid, held];
      }
      return [pid, this.inGrace(entry[1]) ? "unknown" : held];
    }));
  }
}
