import type { RenameSubject } from "./hooks/useRenameState.ts";

interface OpenHeadingDraft {
  text: string;
  mounted: number;
}

// The phone and wide agent pages each mount their own heading, so crossing 640 px remounts it.
const openDrafts = new Map<string, OpenHeadingDraft>();

function draftKey(subject: RenameSubject): string {
  return [subject.machine, subject.occurrenceId ?? subject.id].join("|");
}

/** The unsaved text of a heading's open rename field, or undefined when no field is open. */
export function openHeadingDraft(subject: RenameSubject): string | undefined {
  return openDrafts.get(draftKey(subject))?.text;
}

export function openHeadingRename(subject: RenameSubject, text: string): void {
  openDrafts.set(draftKey(subject), { text, mounted: openDrafts.get(draftKey(subject))?.mounted ?? 0 });
}

export function updateHeadingDraft(subject: RenameSubject, text: string): void {
  const draft = openDrafts.get(draftKey(subject));
  if (draft !== undefined) {
    draft.text = text;
  }
}

export function closeHeadingRename(subject: RenameSubject): void {
  openDrafts.delete(draftKey(subject));
}

/**
 * Counts a mounted open field. When the last one unmounts and no new heading takes it up in the
 * same commit, the draft is dropped, so leaving the page does not reopen the field next visit.
 */
export function holdHeadingDraft(subject: RenameSubject): () => void {
  const key = draftKey(subject);
  const draft = openDrafts.get(key);
  if (draft !== undefined) {
    draft.mounted += 1;
  }
  return () => {
    const held = openDrafts.get(key);
    if (held === undefined) {
      return;
    }
    held.mounted -= 1;
    queueMicrotask(() => {
      if (openDrafts.get(key)?.mounted === 0) {
        openDrafts.delete(key);
      }
    });
  };
}
