import { toast } from "sonner";

/** Text only, so a page that was loaded anew while a picker was open can say the photo was lost. */
export type PhotoNote = Readonly<{ pane: string; terminalId: string; occurrenceId?: string | undefined; text: string; route: string | null }>;

export const PHOTO_NOT_ADDED = "Photo not added";

export function refusePhoto(): void {
  toast.error(PHOTO_NOT_ADDED);
}

const PHOTO_NOTE_KEY = "cairn.photo-pending";

export function writePhotoNote(note: PhotoNote): void {
  try {
    sessionStorage.setItem(PHOTO_NOTE_KEY, JSON.stringify(note));
  } catch (error) {
    // Storage can be blocked or full; the photo still arrives when the page survives.
    console.warn("photo note not saved", error);
  }
}

/** Given a pane, only that pane's note goes. */
export function clearPhotoNote(pane?: string): void {
  try {
    const stored = pane === undefined ? null : JSON.parse(sessionStorage.getItem(PHOTO_NOTE_KEY) ?? "null") as Partial<PhotoNote> | null;
    if (pane === undefined || stored?.pane === pane) {
      sessionStorage.removeItem(PHOTO_NOTE_KEY);
    }
  } catch (error) {
    console.warn("photo note not cleared", error);
  }
}

export function takePhotoNote(): PhotoNote | null {
  try {
    const note = JSON.parse(sessionStorage.getItem(PHOTO_NOTE_KEY) ?? "null") as Partial<PhotoNote> | null;
    sessionStorage.removeItem(PHOTO_NOTE_KEY);
    return typeof note?.pane === "string" && typeof note.text === "string" ? note as PhotoNote : null;
  } catch (error) {
    console.warn("photo note not read", error);
    return null;
  }
}
