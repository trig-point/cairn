import { createHash } from "node:crypto";
import type { AgentPermissionMode } from "@cairn/contract";

import type { FeedConsumer } from "../feed/consumer.ts";
import type { CommandAskPost } from "../operator-asks.ts";

/** A switch that stopped the agent and could not start it again. */
export type FailedSwitch = Readonly<{
  nodeId: string; paneId: string; terminalId: string; occurrenceId: string; cwd: string; name: string;
  kind: string; sessionId: string; permissionMode: AgentPermissionMode; reason: string; requestId: string;
}>;

type Options = Readonly<{
  feed: Pick<FeedConsumer, "subscribe">;
  asks: Readonly<{
    postCommandAsk: (post: CommandAskPost) => string | undefined;
    openAskIds: () => readonly string[];
    withdrawCommandAsk: (id: string) => void;
  }>;
  owner: (nodeId: string) => string | undefined;
  crew: (nodeId: string) => string | undefined;
  onError: (error: Error) => void;
}>;

const hex = (...parts: string[]): string => createHash("sha256").update(parts.join("\0")).digest("hex");

/** Names the machine and session, so a later listing finds their ask with nothing saved beside the asks. */
function sessionPrefix(nodeId: string, sessionId: string): string {
  const digest = hex("restart-failed", nodeId, sessionId);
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
    this.unsubscribe = options.feed.subscribe(({ nodeId, message }) => {
      if (message.type === "agent.state" && message.sessionId != null) this.listed(nodeId, message.sessionId, message.occurrenceId);
    });
  }

  public post(failed: FailedSwitch): void {
    const { nodeId, name, sessionId } = failed;
    const prefix = sessionPrefix(nodeId, sessionId);
    // A new ID for each failure: an ask keeps its runs, and an old result must not show on a new one.
    const id = prefix + hex(failed.requestId).slice(0, 12);
    const text = `cairn lane resume ${name} --kind ${failed.kind} --pane ${failed.paneId} --terminal ${failed.terminalId}`
      + ` --session ${sessionId} --permission-mode ${failed.permissionMode}`;
    this.guard("posted", () => {
      for (const earlier of this.openWith(prefix)) this.withdraw(earlier);
      const refusal = this.options.asks.postCommandAsk({ id, machine: nodeId, owner: this.options.owner(nodeId),
        crew: this.options.crew(nodeId), title: `${name} did not restart`,
        body: `The permission switch stopped ${name} and could not start it again (${failed.reason}). Run the command to resume it.`,
        command: { nodeId, folder: failed.cwd, text } });
      if (refusal !== undefined) throw new Error(refusal);
      this.open?.add(id);
      this.gone.set(id, failed.occurrenceId);
    });
  }

  public close(): void {
    this.unsubscribe();
  }

  private listed(nodeId: string, sessionId: string, occurrenceId: string | undefined): void {
    this.guard("withdrawn", () => {
      this.open ??= new Set(this.options.asks.openAskIds());
      if (this.open.size === 0) return;
      for (const id of this.openWith(sessionPrefix(nodeId, sessionId))) {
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
