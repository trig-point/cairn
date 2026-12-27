/**
 * The one place a canceled message comes back into the box. It writes into the draft Cancel was pressed
 * on, so the text reaches that agent even when another one is open by then.
 */
import { toast } from "sonner";

import { CANCEL_NOTICES, fileOfPicture, type CancelReply, type CanceledSend, type SendStateStore } from "../send/index.ts";
import type { ComposerDraft } from "./composerDrafts.ts";

/** A send ID is never reused, so this returns each message at most once. */
const returned = new Set<string>();

function putBack(draft: ComposerDraft, sends: readonly CanceledSend[]): void {
  const fresh = sends.filter((send) => !returned.has(send.sendId));
  if (fresh.length === 0) return;
  for (const send of fresh) returned.add(send.sendId);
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
  const notice = `${String(lost)} ${lost === 1 ? "picture" : "pictures"} not restored`;
  if (draft.box === undefined) toast.error(notice);
  else draft.box.notice(notice);
}

/** Without an answer, the transcript still says what was taken back. */
function putBackWhenRecorded(draft: ComposerDraft, sends: readonly CanceledSend[], store: Pick<SendStateStore, "get" | "subscribe">): void {
  const look = (): boolean => {
    putBack(draft, sends.filter((send) => store.get(send.sendId)?.status === "canceled"));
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

export function cancelSends({ draft, sends, store, request }: Readonly<{
  draft: ComposerDraft;
  sends: readonly CanceledSend[];
  store: Pick<SendStateStore, "get" | "subscribe"> | undefined;
  request: (sendIds: readonly string[]) => Promise<CancelReply>;
}>): void {
  void request(sends.map((send) => send.sendId)).then((reply) => {
    const unanswered = "failed" in reply || reply.cancel === "unknown";
    if (!("failed" in reply) && reply.inputLine !== undefined) {
      draft.inputLine = reply.inputLine;
      draft.box?.inputLine(reply.inputLine);
    }
    if (!("failed" in reply) && reply.cancel === "canceled") {
      putBack(draft, sends);
      return;
    }
    draft.box?.notice("failed" in reply ? reply.failed : noticeFor(reply));
    if (unanswered && store !== undefined) putBackWhenRecorded(draft, sends, store);
  });
}
