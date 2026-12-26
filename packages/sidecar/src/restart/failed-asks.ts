import { createHash, randomUUID } from "node:crypto";
import { isValidAgentName, type AgentPermissionMode } from "@cairn/contract";

import type { FeedConsumer } from "../feed/consumer.ts";
import type { CommandAskPost } from "../operator-asks.ts";

/** A switch that stopped the agent and could not start it again. */
export type FailedSwitch = Readonly<{
  nodeId: string; paneId: string; terminalId: string; occurrenceId: string; cwd: string; name: string;
  kind: string; sessionId: string; permissionMode: AgentPermissionMode; reason: string;
  /** On a paid key: no advice to resume by hand, which would bill the subscriptions. */
  paid?: true;
}>;

type Options = Readonly<{
  feed: Pick<FeedConsumer, "subscribe" | "getRoster">;
  asks: Readonly<{
    postCommandAsk: (post: CommandAskPost) => string | undefined;
    openAskIds: () => readonly string[];
    withdrawCommandAsk: (id: string) => void;
  }>;
  /** The machine's spawn root, where Run can open a terminal; undefined when the machine does not say. */
  rootFolder: (nodeId: string) => Promise<string | undefined>;
  owner: (nodeId: string) => string | undefined;
  crew: (nodeId: string) => string | undefined;
  onError: (error: Error) => void;
}>;

/** Names the session on any machine, so a later listing finds its ask with nothing saved beside the asks. */
function sessionPrefix(sessionId: string): string {
  const digest = createHash("sha256").update(`restart-failed\0${sessionId}`).digest("hex");
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}-${digest.slice(16, 20)}-`;
}

/** An operator ask for each agent a permission switch closed and could not start, withdrawn once it is listed again. */
export class FailedSwitchAsks {
  /** The open asks; undefined until they are read, so a feed message reads no store after the first. */
  private open: Set<string> | undefined;
  /** The launch each ask is about, which the feed may still publish after the stop. */
  private readonly gone = new Map<string, string>();
  private readonly options: Options;
  private readonly unsubscribe: () => void;

  public constructor(options: Options) {
    this.options = options;
    this.unsubscribe = options.feed.subscribe(({ message }) => {
      if (message.type === "agent.state" && message.sessionId != null) this.listed(message.sessionId, message.occurrenceId);
    });
  }

  public async post(failed: FailedSwitch): Promise<void> {
    const { nodeId, name, sessionId } = failed;
    const root = await this.options.rootFolder(nodeId).catch((error: unknown) => {
      this.options.onError(new Error("Restart ask folder unread", { cause: error }));
      return undefined;
    });
    // A listing during the read above withdraws nothing, and an ask must never name an agent that runs again.
    if (this.options.feed.getRoster().some(({ message }) => message.sessionId === sessionId && message.occurrenceId !== failed.occurrenceId)) return;
    const prefix = sessionPrefix(sessionId);
    // A new ID for each failure: an ask keeps its runs, and an old result must not show on a new one.
    const id = prefix + randomUUID().slice(-12);
    // A person runs the command, so only a name that needs no quoting goes into one. `lane resume` finds the folder.
    const text = isValidAgentName(name) ? `cairn lane resume ${name} --kind ${failed.kind} --pane ${failed.paneId}`
      + ` --terminal ${failed.terminalId} --session ${sessionId} --permission-mode ${failed.permissionMode}` : undefined;
    const next = text === undefined
      ? failed.paid === true ? "Paid conversation: resume it in Cairn Web."
        : `Its name cannot go into a command: resume session ${sessionId} by hand in ${failed.cwd}.`
      : "Run the command to resume it.";
    let earlier: string[] = [];
    this.guard("read", () => { earlier = this.openWith(prefix); });
    // One at a time: an ask that cannot be withdrawn must not hold back the new one.
    for (const old of earlier) this.guard("withdrawn", () => { this.withdraw(old); });
    this.guard("posted", () => {
      const refusal = this.options.asks.postCommandAsk({ id, machine: nodeId, owner: this.options.owner(nodeId),
        crew: this.options.crew(nodeId), title: `${name} did not restart`,
        body: `The permission switch stopped ${name} and could not start it again (${failed.reason}). ${next}`,
        ...(text === undefined ? {} : { command: { nodeId, folder: root ?? failed.cwd, text } }) });
      if (refusal !== undefined) throw new Error(refusal);
      this.open?.add(id);
      this.gone.set(id, failed.occurrenceId);
    });
  }

  public close(): void {
    this.unsubscribe();
  }

  private listed(sessionId: string, occurrenceId: string | undefined): void {
    this.guard("withdrawn", () => {
      this.open ??= new Set(this.options.asks.openAskIds());
      if (this.open.size === 0) return;
      for (const id of this.openWith(sessionPrefix(sessionId))) {
        if (this.gone.get(id) !== occurrenceId) this.withdraw(id);
      }
    });
  }

  private openWith(prefix: string): string[] {
    this.open ??= new Set(this.options.asks.openAskIds());
    return [...this.open].filter((id) => id.startsWith(prefix));
  }

  private withdraw(id: string): void {
    this.options.asks.withdrawCommandAsk(id);
    this.open?.delete(id);
    this.gone.delete(id);
  }

  private guard(what: string, act: () => void): void {
    try {
      act();
    } catch (error: unknown) {
      this.options.onError(new Error(`Restart ask not ${what}: ${error instanceof Error ? error.message : String(error)}`, { cause: error }));
    }
  }
}
