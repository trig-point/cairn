import type {
  CorpusDiscardActionPayload,
  CorpusDiscardActionResult,
  CorpusInboxActionResult,
  CorpusPromoteActionPayload,
  CorpusPromoteActionResult,
} from "@cairn/contract/fleet";

/**
 * The canonical machine's inbox. Types only, so the executor can name it without loading the
 * implementation, which pulls in node:sqlite and is imported only where the port is built.
 */
export interface CorpusInboxPort {
  list(signal: AbortSignal): Promise<CorpusInboxActionResult>;
  promote(payload: CorpusPromoteActionPayload, signal: AbortSignal): Promise<CorpusPromoteActionResult>;
  discard(payload: CorpusDiscardActionPayload, signal: AbortSignal): Promise<CorpusDiscardActionResult>;
}
