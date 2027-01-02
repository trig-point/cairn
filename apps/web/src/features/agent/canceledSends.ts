/**
 * Keeps canceled messages on the draft Cancel was pressed on until the person presses Edit or
 * discards them, so each message reaches that agent even when another one is open by then.
 */
import { MAX_PROMPT_ATTACHMENTS, promptAttachmentProblemText } from "@cairn/contract";
import { CANCEL_NOTICES, fileOfPicture, type CancelReply, type CanceledSend, type SendStateStore } from "../send/index.ts";
import type { CanceledDraft, ComposerDraft } from "./composerDrafts.ts";

/** Sends a Cancel is out for; a second press waits for its answer. */
const asked = new Set<string>();
/** Sends whose Edit is currently adding pictures, so a second press does nothing. */
const editing = new Set<string>();

/** Said in the box if one shows the draft, and otherwise kept with the draft until one does. */
function say(draft: ComposerDraft, notice: string): void {
  if (draft.box === undefined) draft.notice = notice;
  else draft.box.notice(notice);
}

function addCanceled(draft: ComposerDraft, sends: readonly CanceledSend[], route: string): void {
  const fresh: CanceledDraft[] = sends
    .filter((send) => !draft.canceledReturned.has(send.sendId) && !draft.canceled.some((entry) => entry.sendId === send.sendId))
    .map((send) => ({ sendId: send.sendId, text: send.text, route, images: send.images ?? [] }));
  if (fresh.length === 0) return;
  draft.canceled = [...draft.canceled, ...fresh];
  draft.box?.canceled(draft.canceled);
}

function finishEdit(draft: ComposerDraft, entry: CanceledDraft): void {
  draft.route ??= entry.route;
  // Appended: what the operator has typed since stays.
  const append = (current: string): string => [current, entry.text].filter((part) => part !== "").join("\n\n");
  if (draft.box === undefined) draft.text = append(draft.text);
  else draft.box.write(append);
  draft.canceledReturned.add(entry.sendId);
  draft.canceled = draft.canceled.filter((other) => other.sendId !== entry.sendId);
  draft.box?.canceled(draft.canceled);
}

/** Puts text and pictures into the box and only then removes the entry; leaves both alone if pictures do not fit. */
export async function editCanceled(draft: ComposerDraft, sendId: string): Promise<void> {
  const entry = draft.canceled.find((candidate) => candidate.sendId === sendId);
  if (entry === undefined || draft.canceledReturned.has(sendId) || editing.has(sendId)) return;
  if (entry.images.length === 0) {
    finishEdit(draft, entry);
    return;
  }
  if (draft.images.snapshot.drafts.length + entry.images.length > MAX_PROMPT_ATTACHMENTS) {
    say(draft, "Remove a picture first");
    return;
  }
  editing.add(sendId);
  const addedIds: string[] = [];
  try {
    for (let index = 0; index < entry.images.length; index += 1) {
      const before = new Set(draft.images.snapshot.drafts.map((item) => item.id));
      const refusal = await draft.images.add([fileOfPicture(entry.images[index]!, index)]);
      for (const item of draft.images.snapshot.drafts) {
        if (!before.has(item.id)) addedIds.push(item.id);
      }
      if (refusal !== null) {
        for (const id of addedIds) draft.images.remove(id);
        say(draft, refusal === promptAttachmentProblemText("count") ? "Remove a picture first" : refusal);
        return;
      }
    }
    if (draft.canceledReturned.has(sendId) || !draft.canceled.includes(entry)) {
      for (const id of addedIds) draft.images.remove(id);
      return;
    }
    finishEdit(draft, entry);
  } finally {
    editing.delete(sendId);
  }
}

export function discardCanceled(draft: ComposerDraft, sendId: string): void {
  if (!draft.canceled.some((entry) => entry.sendId === sendId)) return;
  draft.canceledReturned.add(sendId);
  draft.canceled = draft.canceled.filter((entry) => entry.sendId !== sendId);
  draft.box?.canceled(draft.canceled);
}

/** Without an answer, the transcript still says what was taken back. */
function addWhenRecorded(draft: ComposerDraft, sends: readonly CanceledSend[], route: string, store: Pick<SendStateStore, "get" | "subscribe">): void {
  const look = (): boolean => {
    addCanceled(draft, sends.filter((send) => store.get(send.sendId)?.status === "canceled"), route);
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
      if (unconfirmed && store !== undefined) addWhenRecorded(draft, sends, route, store);
      return;
    }
    if (reply.cancel === "canceled") addCanceled(draft, sends, route);
    takeAnswer(draft, reply);
    if (reply.cancel === "unknown" && store !== undefined) addWhenRecorded(draft, sends, route, store);
  });
}
