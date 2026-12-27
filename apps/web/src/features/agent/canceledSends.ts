/**
 * The one place a canceled message comes back into the box. It writes into the draft Cancel was pressed
 * on, so the text reaches that agent even when another one is open by then.
 */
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
  if (pictures.length > 0) void draft.images.add(pictures.map(fileOfPicture)).then((refusal) => draft.box?.notice(refusal));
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
    draft.box?.notice("failed" in reply ? reply.failed : CANCEL_NOTICES[reply.cancel as keyof typeof CANCEL_NOTICES]);
    if (unanswered && store !== undefined) putBackWhenRecorded(draft, sends, store);
  });
}
