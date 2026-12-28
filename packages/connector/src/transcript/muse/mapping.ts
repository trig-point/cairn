/**
 * Folds `view/page` events into chat items: what the person wrote, what the agent wrote, tool calls
 * (a `!` command included), compactions and failed turns. Everything else is left out and counted.
 * An item arrives as several events; its highest revision wins.
 */
import { createHash } from "node:crypto";
import { findSentIds, type SentId } from "@cairn/contract";
import { CAIRN_CODEX_SESSION_LINE } from "../../codex-thread.ts";
import {
  boundedLine, changedBetween, clipOf, clipText, countDrop, firstIndexAtOrAfter, inputSummaryOf, isRecord,
  itemIdFor, kindName, RecordChain, recordedAtOf, stringField, type ClippedText, type Position,
} from "../indexed-paging.ts";
import type { MaskedItem, MaskedText, TextMask } from "../mask.ts";

const INPUT_SUMMARY_FIELDS = ["command", "file_path", "path", "pattern", "query", "url", "description"] as const;
const NO_TEXT = "" as MaskedText;

type ItemContent = Readonly<{
  kind: "you" | "agent" | "tool" | "divider";
  text: ClippedText | null;
  toolName: MaskedText;
  inputSummary: MaskedText;
  sentIds: readonly SentId[];
}>;
type IndexedItem = ItemContent & { readonly itemId: string; readonly position: Position; readonly recordedAt: string | null; revision: number; changedAt: number };
type Mapped = ItemContent | string | undefined;

export class MuseSessionIndex {
  public readonly items: IndexedItem[] = [];
  public readonly drops = new Map<string, number>();
  /** Where the next `view/page` continues; unchanged by an empty page. */
  public viewCursor: string | undefined;
  private readonly events = new RecordChain();
  private eventCount = 0;
  private readonly itemsById = new Map<string, IndexedItem>();
  private readonly leftOut = new Set<string>();

  public get endOffset(): number { return this.events.endOffset; }
  public get end(): Position { return this.events.end; }
  public isBoundary(offset: number): boolean { return this.events.isBoundary(offset); }
  public checkAt(offset: number): string | undefined { return this.events.checkAt(offset); }
  public firstIndexAtOrAfter(position: Position): number { return firstIndexAtOrAfter(this.items, position); }
  public changedBetween(from: Position, before: number, watermark: number): number[] {
    return changedBetween(this.items, from, before, watermark);
  }

  /** Cursors count events, not bytes, so a rebuilt index of the same conversation accepts them. */
  public append(event: unknown, clipBytes: number, mask: TextMask): void {
    const offset = this.eventCount;
    this.eventCount += 1;
    this.events.append(offset, createHash("sha256").update(JSON.stringify(event)).digest("hex"), this.eventCount);
    if (!isRecord(event) || !isRecord(event.params)) {
      countDrop(this.drops, "event:malformed");
      return;
    }
    const params = event.params;
    if (typeof params.viewCursor === "string") this.viewCursor = params.viewCursor;
    if (event.method === "turn/completed") {
      this.failedTurn(offset, params, clipBytes, mask);
      return;
    }
    if (typeof event.method !== "string" || !event.method.startsWith("item/")) return;
    const source = params.item;
    if (!isRecord(source) || typeof source.itemId !== "string" || typeof source.revision !== "number") {
      countDrop(this.drops, "item:malformed");
      return;
    }
    const content = contentOf(source, clipBytes, mask);
    if (content === undefined) return;
    if (typeof content === "string") {
      if (!this.leftOut.has(source.itemId)) countDrop(this.drops, content);
      this.leftOut.add(source.itemId);
      return;
    }
    this.put(itemIdFor(`muse:${source.itemId}`), offset, source.revision, recordedAtOf(source.recordedAt), content);
  }

  private failedTurn(offset: number, params: Record<string, unknown>, clipBytes: number, mask: TextMask): void {
    const reason = stringField(params, "reason");
    if (params.terminal !== "failed" || reason === undefined) return;
    this.put(itemIdFor(`muse:turn:${String(params.turnId)}`), offset, 0, null,
      { kind: "agent", text: clipText(mask(reason), clipBytes), toolName: NO_TEXT, inputSummary: NO_TEXT, sentIds: [] });
  }

  private put(itemId: string, offset: number, revision: number, recordedAt: string | null, content: ItemContent): void {
    const held = this.itemsById.get(itemId);
    if (held === undefined) {
      const item = { ...content, itemId, position: { offset, sub: 0 }, recordedAt, revision, changedAt: offset };
      this.itemsById.set(itemId, item);
      this.items.push(item);
    } else if (revision > held.revision) {
      Object.assign(held, content, { revision, changedAt: offset });
    }
  }
}

/** A string is the reason an item is left out; undefined is an item with nothing to show yet. */
function contentOf(item: Record<string, unknown>, clipBytes: number, mask: TextMask): Mapped {
  const clipped = (value: string): ClippedText => clipText(mask(value), clipBytes);
  const message = { toolName: NO_TEXT, inputSummary: NO_TEXT, sentIds: [] };
  if (item.kind === "userMessage") {
    const text = stringField(item, "displayText") ?? stringField(item, "text");
    if (text === undefined || text.trim() === "") return "empty-prompt";
    if (text.trim() === CAIRN_CODEX_SESSION_LINE) return "cairn-session-line";
    return { ...message, kind: "you", text: clipped(text), sentIds: findSentIds(mask(text)).ids };
  }
  if (item.kind === "agentMessage") {
    const text = stringField(item, "text");
    return text === undefined ? undefined : { ...message, kind: "agent", text: clipped(text) };
  }
  if (item.kind === "toolCall" || item.kind === "userShell") {
    const shell = item.kind === "userShell";
    const output = stringField(item, "visibleOutput") ?? stringField(item, "failureReason");
    return {
      kind: "tool",
      toolName: boundedLine(mask(shell ? "shell" : stringField(item, "tool") ?? "unknown")),
      inputSummary: inputSummaryOf(shell ? { command: item.commandText } : argumentsOf(item.args), INPUT_SUMMARY_FIELDS, mask),
      text: output === undefined ? (item.status === "inProgress" ? null : clipped("")) : clipped(output),
      sentIds: [],
    };
  }
  if (item.kind === "compaction") {
    return item.status === "completed" && (item.outcome === undefined || item.outcome === "compacted")
      ? { ...message, kind: "divider", text: null }
      : undefined;
  }
  return kindName("item:", item.kind);
}

/** The model's argument JSON arrives verbatim and may not parse. */
function argumentsOf(args: unknown): unknown {
  if (typeof args !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(args);
    return isRecord(parsed) ? parsed : { command: args };
  } catch {
    return { command: args };
  }
}

export function toMuseTranscriptItem(item: IndexedItem): MaskedItem {
  const base = { itemId: item.itemId, recordedAt: item.recordedAt, revision: item.revision };
  if (item.kind === "divider") return { ...base, kind: "divider", reason: "compaction" };
  if (item.kind === "tool") {
    return { ...base, kind: "tool", toolName: item.toolName, inputSummary: item.inputSummary,
      text: item.text?.text ?? null, clip: clipOf(item.text), abandoned: false };
  }
  return { ...base, kind: item.kind, text: item.text?.text ?? NO_TEXT, clip: clipOf(item.text), abandoned: false,
    ...(item.sentIds.length === 0 ? {} : { sentIds: item.sentIds }) };
}
