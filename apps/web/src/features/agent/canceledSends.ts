/**
 * The one place a canceled message comes back into the box. It writes into the draft Cancel was pressed
 * on, so the text reaches that agent even when another one is open by then.
 */
import type { InputLineRows } from "@cairn/contract";

import { CANCEL_NOTICES, fileOfPicture, type CancelReply, type CanceledSend, type SendStateStore } from "../send/index.ts";
import type { ComposerDraft } from "./composerDrafts.ts";

/** A send ID is never reused, so this returns each message at most once. */
const returned = new Set<string>();
/** Sends a Cancel is out for; a second press waits for its answer. */
const asked = new Set<string>();

/** Said in the box if one shows the draft, and otherwise kept with the draft until one does. */
function say(draft: ComposerDraft, notice: string): void {
  if (draft.box === undefined) draft.notice = notice;
  else draft.box.notice(notice);
}

function putBack(draft: ComposerDraft, sends: readonly CanceledSend[], route: string): void {
  const fresh = sends.filter((send) => !returned.has(send.sendId));
  if (fresh.length === 0) return;
  for (const send of fresh) returned.add(send.sendId);
  draft.route ??= route;
  // Appended: what the operator has typed since stays.
  const append = (current: string): string => [current, ...fresh.map((send) => send.text)].filter((part) => part !== "").join("\n\n");
  if (draft.box === undefined) draft.text = append(draft.text);
  else draft.box.write(append);
  const pictures = fresh.flatMap((send) => send.images ?? []);
  if (pictures.length > 0) void restorePictures(draft, pictures);
}

/** One at a time, so a picture over the box's limit is counted and the ones after it still get their turn. */
async function restorePictures(draft: ComposerDraft, pictures: readonly string[]): Promise<void> {
  const refusals = await Promise.all(pictures.map((picture, index) => draft.images.add([fileOfPicture(picture, index)])));
  const lost = refusals.filter((refusal) => refusal !== null).length;
  if (lost === 0) return;
  say(draft, `${String(lost)} ${lost === 1 ? "picture" : "pictures"} not restored`);
}

/** Without an answer, the transcript still says what was taken back. */
function putBackWhenRecorded(draft: ComposerDraft, sends: readonly CanceledSend[], route: string, store: Pick<SendStateStore, "get" | "subscribe">): void {
  const look = (): boolean => {
    putBack(draft, sends.filter((send) => store.get(send.sendId)?.status === "canceled"), route);
    return sends.every((send) => ["canceled", "seen", "failed", undefined].includes(store.get(send.sendId)?.status));
  };
  if (look()) return;
  const stop = store.subscribe(() => {
    if (look()) stop();
  });
}

/** A refusal that shows rows is about the input line; one without is about what else waits. */
function noticeFor(reply: Exclude<CancelReply, Readonly<{ failed: string }>>): string {
  if (reply.cancel === "refused" && reply.inputLine !== undefined) return "Input line has text";
  return CANCEL_NOTICES[reply.cancel as keyof typeof CANCEL_NOTICES];
}

/** An unread line is said together with the outcome, so neither notice replaces the other. */
function sayOutcome(draft: ComposerDraft, reply: Exclude<CancelReply, Readonly<{ failed: string }>>): void {
  const unread = reply.inputLine?.unread === true;
  // A refusal over an unread line has no other reason to give.
  const outcome = reply.cancel === "canceled" || (reply.cancel === "refused" && unread) ? undefined : noticeFor(reply);
  const notices = [outcome, unread ? "Input line not read" : undefined].filter((notice) => notice !== undefined);
  if (notices.length > 0) say(draft, notices.join(". "));
  if (reply.inputLine !== undefined && !unread) showLine(draft, reply.inputLine);
}

/** Rows that stand in the input line go to the line's own notice. */
function showLine(draft: ComposerDraft, line: InputLineRows): void {
  draft.inputLine = line;
  draft.box?.inputLine(line);
}

export function cancelSends({ draft, sends, route, store, request }: Readonly<{
  draft: ComposerDraft;
  sends: readonly CanceledSend[];
  /** Where the draft would send, for text that comes back into an empty one. */
  route: string;
  store: Pick<SendStateStore, "get" | "subscribe"> | undefined;
  request: (sendIds: readonly string[]) => Promise<CancelReply>;
}>): void {
  const sendIds = sends.map((send) => send.sendId);
  if (sendIds.some((id) => asked.has(id))) return;
  for (const id of sendIds) asked.add(id);
  void request(sendIds).then((reply) => {
    for (const id of sendIds) asked.delete(id);
    if ("failed" in reply) {
      say(draft, reply.failed);
      // "Not sent" is definite; only an unconfirmed Cancel can still turn out to have worked.
      if (reply.failed === CANCEL_NOTICES.unknown && store !== undefined) putBackWhenRecorded(draft, sends, route, store);
      return;
    }
    if (reply.cancel === "canceled") putBack(draft, sends, route);
    sayOutcome(draft, reply);
    if (reply.cancel === "unknown" && store !== undefined) putBackWhenRecorded(draft, sends, route, store);
  });
}
