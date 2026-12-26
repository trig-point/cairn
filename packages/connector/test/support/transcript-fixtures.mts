import type { TranscriptItem } from "@cairn/contract/fleet";
import type { MaskedItem, MaskedText } from "../../src/transcript/mask.ts";
import type {
  TranscriptReader,
  TranscriptReaderPage,
  TranscriptReadRequest,
} from "../../src/transcript/registry.ts";

export function agentItem(itemId: string, text: string): MaskedItem {
  return {
    itemId,
    revision: 0,
    recordedAt: "2026-09-29T12:00:00.000Z",
    kind: "agent",
    text: text as MaskedText,
    clip: { clipped: false },
    abandoned: false,
  };
}

/**
 * Walks a fixed list by position: the cursor is the boundary index. Reading after goes oldest
 * first from the boundary; reading before goes newest first, starting at the newest without a cursor.
 */
export class ListReader implements TranscriptReader {
  public readonly requests: TranscriptReadRequest[] = [];
  private readonly source: readonly MaskedItem[];

  public constructor(source: readonly TranscriptItem[]) {
    this.source = source as readonly MaskedItem[];
  }

  public read(request: TranscriptReadRequest): Promise<TranscriptReaderPage> {
    this.requests.push(request);
    const total = this.source.length;
    if (request.direction === "after") {
      const start = request.cursor === undefined ? 0 : Number(request.cursor);
      const end = Math.min(total, start + request.limit);
      return Promise.resolve({
        entries: this.source.slice(start, end).map((item, offset) => ({
          item,
          resumeCursor: String(start + offset + 1),
        })),
        cursor: String(end),
        reachedEnd: end === total,
      });
    }
    const start = request.cursor === undefined ? total : Number(request.cursor);
    const end = Math.max(0, start - request.limit);
    return Promise.resolve({
      entries: this.source.slice(end, start).reverse().map((item, offset) => ({
        item,
        resumeCursor: String(start - offset - 1),
      })),
      cursor: String(end),
      reachedEnd: end === 0,
    });
  }
}
