import type { CorpusWriteActionPayload, CorpusWriteActionResult } from "@cairn/contract/fleet";
import { callPublisherTool, type PublisherCallOptions, type PublisherCommand } from "./mcp-stdio.ts";
import { interpretPublisherReply, publisherReplyKind, publisherToolCall } from "./publisher-reply.ts";

/** The canonical machine's corpus writer. A connector without one never offers corpus.write. */
export interface CorpusPublisherPort {
  /** `remainingMs` is the time left on the action's own deadline, never a payload value. */
  publish(payload: CorpusWriteActionPayload, signal: AbortSignal, remainingMs: number): Promise<CorpusWriteActionResult>;
}

/**
 * The child's clock begins at its own process start, so spawning comes out of the budget: the budget-echo
 * test measured 14 ms on the M1, 11 ms on Linux CI, and 47 ms on the Windows CI runner. The reserve is
 * about 20 times the slowest of those to cover a loaded machine.
 */
export const PUBLISHER_SPAWN_RESERVE_MS = 1_000;

/**
 * Calls the installed publisher bundle through its own MCP tools, one child per write, so the
 * staging gate, convention checks and secret scan are the ones the local MCP runs. The bundle
 * reads its own corpus config; this adapter never names a corpus path.
 */
export class McpStdioCorpusPublisher implements CorpusPublisherPort {
  readonly #command: PublisherCommand;
  readonly #environment: NodeJS.ProcessEnv;
  readonly #scheduleKill: PublisherCallOptions["scheduleKill"];

  public constructor(
    command: PublisherCommand,
    environment: NodeJS.ProcessEnv = process.env,
    scheduleKill?: PublisherCallOptions["scheduleKill"],
  ) {
    this.#command = command;
    this.#environment = environment;
    this.#scheduleKill = scheduleKill;
  }

  public async publish(
    payload: CorpusWriteActionPayload,
    signal: AbortSignal,
    remainingMs: number,
  ): Promise<CorpusWriteActionResult> {
    if (!Number.isFinite(remainingMs)) throw new RangeError("remainingMs must be a finite number");
    const budgetMs = Math.floor(remainingMs) - PUBLISHER_SPAWN_RESERVE_MS;
    if (budgetMs <= 0) {
      return { outcome: "publisher-rejected", code: "DEADLINE_EXCEEDED", message: "Too little time was left to start the publisher. Nothing was published." };
    }
    const { toolName, toolArguments } = publisherToolCall(payload);
    const call = await callPublisherTool(
      this.#command,
      toolName,
      toolArguments,
      signal,
      {
        ...this.#environment,
        CAIRN_PUBLISHER_DIRECT_RECEIPTS: payload.directWriteReceipts === true ? "1" : "0",
        CAIRN_PUBLISHER_BUDGET_MS: String(budgetMs),
      },
      {
        // A refusal needs no audit line; a success is decided once its own audit line has arrived.
        isConclusive: (soFar) => {
          const result = interpretPublisherReply(publisherReplyKind(payload), soFar);
          return soFar.isError || result.outcome === "written" || result.outcome === "knowledge-recorded"
            || result.outcome === "knowledge-topic-named";
        },
        ...(this.#scheduleKill === undefined ? {} : { scheduleKill: this.#scheduleKill }),
      },
    );
    return interpretPublisherReply(publisherReplyKind(payload), call);
  }
}
