import type { ChatSentPrompt } from "@cairn/chat-view/chatTypes";
import type { TranscriptItem } from "./merge.ts";
import type { TranscriptReadMessage } from "@cairn/contract";
import { CHAT_HISTORY_ITEM_CAP } from "./controller.ts";
import { isSlashPrompt } from "@cairn/contract";

export type { ChatSentPrompt };

/** The send fields the chat reads, so the chat does not depend on the send feature's own types. */
interface SendRecordFields {
  readonly id: string;
  readonly kind: "input" | "prompt";
  readonly text: string;
  readonly sentAt: string;
  readonly status: string;
  readonly deliveryNote?: string;
}

/**
 * The composer's prompts the chat echoes. A refused send never reached the pane, and a slash
 * command is an instruction to the agent's own interface, which the readers do not record as a
 * message, so neither could ever be matched and both would stay pending.
 */
export function chatSentPrompts(
  sends: readonly SendRecordFields[],
  /** The bytes of a send's images, held only until the machine first replies. */
  imagesOf: (sendId: string) => readonly Readonly<{ data: string }>[] | undefined = () => undefined,
): readonly ChatSentPrompt[] {
  return sends
    .filter((send) => send.kind === "prompt" && send.status !== "failed" && !isSlashPrompt(send.text))
    .map((send) => toChatEcho(send, imagesOf(send.id)));
}

// Base64 of the JPEG signature; the only other type a send takes is PNG.
const dataUrl = ({ data }: Readonly<{ data: string }>): string => `data:image/${data.startsWith("/9j/") ? "jpeg" : "png"};base64,${data}`;

function toChatEcho(send: SendRecordFields, images: readonly Readonly<{ data: string }>[] | undefined): ChatSentPrompt {
  const echo = { sendId: send.id, text: send.text, sentAt: send.sentAt, ...(images === undefined ? {} : { images: images.map(dataUrl) }) };
  if (send.status !== "not-seen" && send.status !== "unconfirmed") return echo;
  return { ...echo, statusLabel: send.deliveryNote === "Prompt not submitted" ? "Not sent" : "Not confirmed" };
}

/** Records excluded from matching a send. */
export interface EchoAnchor {
  readonly knownIds: ReadonlySet<string>;
}

export function echoAnchor(items: readonly TranscriptItem[]): EchoAnchor {
  return { knownIds: new Set(items.map((item) => item.itemId)) };
}

/**
 * How far the machine's record time may sit before the browser's send time and still be this
 * send's record. It keeps an older message the chat had not read yet, such as one an older page
 * brings, from taking the echo, and allows for two clocks that disagree.
 */
const ECHO_CLOCK_ALLOWANCE_MS = 5 * 60_000;

// A machine records each attached path as text. Older Claude Code histories hold an "[Image #N]" token at
// the start, a bare "Attached image:" line and an image block, which the reader renders as "[image]".
const IMAGE_TOKEN_PATTERN = /\[Image #\d+\] ?/gu;
const TRAILING_IMAGE_LINES_PATTERN = /(?:\n(?:Attached image:[^\n]*|\[image\])?)+$/u;

/** The prompt as the operator typed it, without the image tokens and lines the agent records. */
function normalizedText(text: string): string {
  const unified = text.replaceAll("\r\n", "\n").replace(IMAGE_TOKEN_PATTERN, "");
  return `\n${unified}`.replace(TRAILING_IMAGE_LINES_PATTERN, "").trim();
}

function textMatches(item: Extract<TranscriptItem, { kind: "you" }>, sent: string): boolean {
  const recorded = normalizedText(item.text);
  const expected = normalizedText(sent);
  // A long prompt arrives clipped to its first bytes, so its start is all there is to compare.
  return recorded === expected || (item.clip.clipped && recorded.length > 0 && expected.startsWith(recorded));
}

function recordedAfterSend(item: TranscriptItem, sentAt: string): boolean {
  if (item.recordedAt === null) {
    return true;
  }
  const recordedMs = Date.parse(item.recordedAt);
  const sentMs = Date.parse(sentAt);
  return !Number.isFinite(recordedMs) || !Number.isFinite(sentMs) || recordedMs >= sentMs - ECHO_CLOCK_ALLOWANCE_MS;
}

/** Only web-operator prompts (or unrecorded legacy items from pre-52 sidecars) can satisfy a composer echo. */
function isEligibleEchoRecord(item: TranscriptItem): item is Extract<TranscriptItem, { kind: "you" }> {
  return item.kind === "you"
    && (item.sender === undefined || (item.sender.kind === "operator" && item.sender.via !== "ask"));
}

/**
 * Whole turns match first so a merged turn cannot take a send with its own record.
 * A merged turn must be fully explained by two or more sends in order.
 */
export function matchEchoes(
  matched: ReadonlyMap<string, string>,
  sends: readonly ChatSentPrompt[],
  anchors: ReadonlyMap<string, EchoAnchor>,
  items: readonly TranscriptItem[],
): ReadonlyMap<string, string> {
  const pairs = new Map(matched);
  const held = new Set(pairs.values());
  const pending = sends
    .filter((send) => !pairs.has(send.sendId) && anchors.has(send.sendId))
    .sort((left, right) => left.sentAt.localeCompare(right.sentAt) || left.sendId.localeCompare(right.sendId));
  for (const send of pending) {
    const anchor = anchors.get(send.sendId) as EchoAnchor;
    const record = items.find((item): item is Extract<TranscriptItem, { kind: "you" }> =>
      isEligibleEchoRecord(item)
      && !held.has(item.itemId)
      && !anchor.knownIds.has(item.itemId)
      && textMatches(item, send.text)
      && recordedAfterSend(item, send.sentAt));
    if (record !== undefined) {
      pairs.set(send.sendId, record.itemId);
      held.add(record.itemId);
    }
  }
  for (const item of items) {
    if (isEligibleEchoRecord(item) && !item.clip.clipped && !held.has(item.itemId)) {
      matchMergedTurn(item, pending, anchors, pairs);
    }
  }
  return pairs;
}

function matchMergedTurn(
  item: Extract<TranscriptItem, { kind: "you" }>,
  pending: readonly ChatSentPrompt[],
  anchors: ReadonlyMap<string, EchoAnchor>,
  pairs: Map<string, string>,
): void {
  const lines = normalizedText(item.text).split("\n");
  if (lines.length < 2) return;
  const matched: string[] = [];
  let nextLine = 0;
  for (const send of pending) {
    if (pairs.has(send.sendId) || anchors.get(send.sendId)?.knownIds.has(item.itemId) || !recordedAfterSend(item, send.sentAt)) continue;
    const text = normalizedText(send.text);
    if (!text) continue;
    const end = nextLine + text.split("\n").length;
    if (end > lines.length || lines.slice(nextLine, end).join("\n").trim() !== text) continue;
    matched.push(send.sendId);
    nextLine = end;
    if (nextLine === lines.length) break;
  }
  if (nextLine !== lines.length || matched.length < 2) return;
  for (const sendId of matched) pairs.set(sendId, item.itemId);
}

/** Sends match records by text, so the type and size say whether a record's image is this copy. */
function isCopyOf(url: string, image: Readonly<{ type: string; sizeBytes: number }>): boolean {
  const data = url.slice(url.indexOf(",") + 1);
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return url.startsWith(`data:image/${image.type};`) && (data.length / 4) * 3 - padding === image.sizeBytes;
}

/**
 * Each image copy has one owner: the store's echo, then its record here. A merged turn keeps the host's
 * pictures, and so does a box the host has no image for.
 */
function handOverCopies(tracking: EchoTracking, items: readonly TranscriptItem[]): void {
  const claimed = [...tracking.matched.values()];
  for (const [sendId, itemId] of tracking.matched) {
    const images = tracking.prompts.get(sendId)?.images;
    if (images === undefined || claimed.indexOf(itemId) !== claimed.lastIndexOf(itemId)) continue;
    const record = items.find((item) => item.itemId === itemId);
    if (record?.kind !== "you" || record.images?.length !== images.length) continue;
    const kept = images.map((url, index) => {
      const image = record.images?.[index];
      return image?.state === "kept" && isCopyOf(url, image) ? url : undefined;
    });
    if (kept.some((url) => url !== undefined)) tracking.copies.set(itemId, kept);
  }
}

interface EchoTracking {
  readonly beforeMount: Set<string>;
  readonly anchors: Map<string, EchoAnchor>;
  readonly segments: Map<string, number>;
  readonly prompts: Map<string, ChatSentPrompt>;
  readonly observedIds: Set<string>;
  /** Image copies handed from a matched echo to its record, by item ID. */
  readonly copies: Map<string, (string | undefined)[]>;
  matched: ReadonlyMap<string, string>;
  sessionId: string | null;
  segmentSerial: number;
}

export interface ChatEchoScope {
  readonly nodeId: string;
  readonly vendor: TranscriptReadMessage["vendor"];
  readonly paneId: string;
}

/** Keeps pending echoes and their original anchors when an agent's chat unmounts. */
export class ChatEchoStore {
  readonly #agents = new Map<string, { scope: ChatEchoScope; tracking: EchoTracking }>();
  readonly #onChange: () => void;

  public constructor(onChange: () => void = () => undefined) {
    this.#onChange = onChange;
  }

  public pending(
    scope: ChatEchoScope,
    sentPrompts: readonly ChatSentPrompt[],
    items: readonly TranscriptItem[],
    sessionId: string | null,
  ): readonly ChatSentPrompt[] {
    const key = JSON.stringify([scope.nodeId, scope.vendor, scope.paneId]);
    let tracking = this.#agents.get(key)?.tracking;
    if (tracking === undefined) {
      tracking = {
        beforeMount: new Set(sentPrompts.map((send) => send.sendId)),
        anchors: new Map(),
        segments: new Map(),
        prompts: new Map(),
        observedIds: new Set(),
        copies: new Map(),
        matched: new Map(),
        sessionId: null,
        segmentSerial: 0,
      };
      this.#agents.set(key, { scope, tracking });
    }
    if (sessionId !== null && sessionId !== tracking.sessionId) {
      tracking.sessionId = sessionId;
      tracking.segmentSerial += 1;
      tracking.copies.clear();
    }
    const segmentSerial = sessionId === null ? 0 : tracking.segmentSerial;
    const currentIds = new Set(sentPrompts.map((send) => send.sendId));
    for (const sendId of tracking.prompts.keys()) {
      if (!currentIds.has(sendId)) {
        tracking.prompts.delete(sendId);
        tracking.anchors.delete(sendId);
        tracking.segments.delete(sendId);
      }
    }
    // An earlier pending echo must not reuse a record another send already claimed.
    tracking.matched = new Map([...tracking.matched].filter(([sendId, itemId]) =>
      currentIds.has(sendId) || [...tracking.anchors.values()].some((anchor) => !anchor.knownIds.has(itemId))));
    for (const [sendId, seenIn] of tracking.segments) {
      if (seenIn === 0 && segmentSerial !== 0) {
        tracking.segments.set(sendId, segmentSerial);
      } else if (segmentSerial !== 0 && seenIn !== segmentSerial) {
        tracking.beforeMount.add(sendId);
        tracking.anchors.delete(sendId);
        tracking.segments.delete(sendId);
        tracking.prompts.delete(sendId);
      }
    }
    const visible = sentPrompts.filter((send) => !tracking.beforeMount.has(send.sendId) && !tracking.matched.has(send.sendId));
    for (const send of visible) {
      if (!tracking.anchors.has(send.sendId)) {
        // Machine clocks cannot establish which records the chat had already seen.
        tracking.anchors.set(send.sendId, { knownIds: new Set(tracking.observedIds) });
        tracking.segments.set(send.sendId, segmentSerial);
        tracking.prompts.set(send.sendId, send);
      }
    }
    tracking.matched = matchEchoes(tracking.matched, [...tracking.prompts.values()], tracking.anchors, items);
    handOverCopies(tracking, items);
    for (const sendId of tracking.matched.keys()) {
      tracking.beforeMount.add(sendId);
      tracking.anchors.delete(sendId);
      tracking.segments.delete(sendId);
      tracking.prompts.delete(sendId);
    }
    for (const item of items) {
      tracking.observedIds.delete(item.itemId);
      tracking.observedIds.add(item.itemId);
    }
    while (tracking.observedIds.size > CHAT_HISTORY_ITEM_CAP) {
      tracking.observedIds.delete(tracking.observedIds.values().next().value as string);
    }
    this.#onChange();
    return [...tracking.prompts.values()];
  }

  public hasPending(key: { nodeId: string; vendor: TranscriptReadMessage["vendor"]; sessionId: string }): boolean {
    return [...this.#agents.values()].some(({ scope, tracking }) =>
      scope.nodeId === key.nodeId && scope.vendor === key.vendor && tracking.sessionId === key.sessionId && tracking.anchors.size > 0);
  }

  public copiesOf(scope: ChatEchoScope, itemId: string): readonly (string | undefined)[] | undefined {
    return this.#tracking(scope)?.copies.get(itemId);
  }

  public releaseCopy(scope: ChatEchoScope, itemId: string, index: number): void {
    const copies = this.#tracking(scope)?.copies;
    const held = copies?.get(itemId);
    if (held === undefined) return;
    const left = held.with(index, undefined);
    if (left.some((url) => url !== undefined)) copies?.set(itemId, left);
    else copies?.delete(itemId);
  }

  #tracking(scope: ChatEchoScope): EchoTracking | undefined {
    return this.#agents.get(JSON.stringify([scope.nodeId, scope.vendor, scope.paneId]))?.tracking;
  }

  public received(scope: ChatEchoScope): readonly string[] {
    return [...(this.#tracking(scope)?.matched.keys() ?? [])];
  }

  public removeSession(key: { nodeId: string; vendor: TranscriptReadMessage["vendor"]; sessionId: string }): void {
    for (const [id, { scope, tracking }] of this.#agents) {
      if (scope.nodeId === key.nodeId && scope.vendor === key.vendor && tracking.sessionId === key.sessionId) {
        this.#agents.delete(id);
      }
    }
    this.#onChange();
  }

  public syncPanes(liveNodes: ReadonlySet<string>, panes: readonly { nodeId: string; paneId: string }[]): void {
    for (const [id, { scope, tracking }] of this.#agents) {
      if (tracking.sessionId === null && liveNodes.has(scope.nodeId)
        && !panes.some((pane) => pane.nodeId === scope.nodeId && pane.paneId === scope.paneId)) {
        this.#agents.delete(id);
      }
    }
    this.#onChange();
  }

  public clear(): void {
    this.#agents.clear();
    this.#onChange();
  }
}
