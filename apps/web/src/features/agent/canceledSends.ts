/**
 * Keeps canceled messages editable until the person presses Edit. It writes into the draft Cancel
 * was pressed on, so the text reaches that agent even when another one is open by then.
 */
import { CANCEL_NOTICES, canceledEdits, fileOfPicture, type CancelReply, type CanceledSend, type SendStateStore } from "../send/index.ts";
import type { ComposerDraft } from "./composerDrafts.ts";

/** Sends a Cancel is out for; a second press waits for its answer. */
const asked = new Set<string>();

/** Said in the box if one shows the draft, and otherwise kept with the draft until one does. */
function say(draft: ComposerDraft, notice: string): void {
  if (draft.box === undefined) draft.notice = notice;
  else draft.box.notice(notice);
}

function putIntoBox(draft: ComposerDraft, send: CanceledSend, route: string): void {
  draft.route ??= route;
  // Appended: what the operator has typed since stays.
  const append = (current: string): string => [current, send.text].filter((part) => part !== "").join("\n\n");
  if (draft.box === undefined) draft.text = append(draft.text);
  else draft.box.write(append);
  const pictures = send.images ?? [];
  if (pictures.length > 0) void restorePictures(draft, pictures);
}

/** Without every picture the send carried, Edit would restore only part of it. */
function hasFullCopy(send: CanceledSend, store: Pick<SendStateStore, "get"> | undefined): boolean {
  const expectedPictures = store?.get(send.sendId)?.attachmentCount ?? 0;
  return (send.images?.length ?? 0) >= expectedPictures;
}

function offerEditable(
  draft: ComposerDraft,
  sends: readonly CanceledSend[],
  route: string,
  store: Pick<SendStateStore, "get"> | undefined,
): void {
  for (const send of sends) {
    if (!hasFullCopy(send, store)) continue;
    canceledEdits.offer(send.sendId, () => putIntoBox(draft, send, route));
  }
}

/** One at a time, so a picture over the box's limit is counted and the ones after it still get their turn. */
async function restorePictures(draft: ComposerDraft, pictures: readonly string[]): Promise<void> {
  const refusals = await Promise.all(pictures.map((picture, index) => draft.images.add([fileOfPicture(picture, index)])));
  const lost = refusals.filter((refusal) => refusal !== null).length;
  if (lost === 0) return;
  say(draft, `${String(lost)} ${lost === 1 ? "picture" : "pictures"} not restored`);
}

/** Without an answer, the transcript still says what was taken back. */
function offerWhenRecorded(draft: ComposerDraft, sends: readonly CanceledSend[], route: string, store: Pick<SendStateStore, "get" | "subscribe">): void {
  const look = (): boolean => {
    offerEditable(draft, sends.filter((send) => store.get(send.sendId)?.status === "canceled"), route, store);
    return sends.every((send) => ["canceled", "seen", "failed", undefined].includes(store.get(send.sendId)?.status));
  };
  if (look()) return;
  const stop = store.subscribe(() => {
    if (look()) stop();
  });
}

type Answer = Exclude<CancelReply, Readonly<{ failed: string }>>;

/** The answer's line replaces what is shown, and the outcome and an unread line are said in one notice. */
function takeAnswer(draft: ComposerDraft, { cancel, inputLine }: Answer): void {
  const unread = inputLine.unread === true;
  const hasText = inputLine.tooLong === true || (inputLine.rows?.length ?? 0) > 0;
  const shown = hasText ? inputLine : undefined;
  draft.inputLine = shown;
  draft.box?.inputLine(shown);
  // A refusal over an unread line has no other reason to give, only that nothing was canceled.
  const outcome = cancel === "canceled" ? undefined
    : cancel === "refused" && unread ? "Not canceled"
    : cancel === "refused" && hasText ? "Input line has text" : CANCEL_NOTICES[cancel];
  const notices = [outcome, unread ? "Input line not read" : undefined].filter((notice) => notice !== undefined);
  if (notices.length > 0) say(draft, notices.join(". "));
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
      // Every other failure is definite, and "Not sent" beside a waiting message would read as if it never went out.
      const unconfirmed = reply.failed === CANCEL_NOTICES.unknown;
      if (!unconfirmed) say(draft, "Not canceled");
      // A lost reply says nothing about the line, so what was shown of it no longer holds.
      else takeAnswer(draft, { cancel: "unknown", inputLine: { unread: true } });
      if (unconfirmed && store !== undefined) offerWhenRecorded(draft, sends, route, store);
      return;
    }
    if (reply.cancel === "canceled") offerEditable(draft, sends, route, store);
    takeAnswer(draft, reply);
    if (reply.cancel === "unknown" && store !== undefined) offerWhenRecorded(draft, sends, route, store);
  });
}
