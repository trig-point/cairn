import { createContext, type MutableRefObject } from "react";
import type { CancelOutcome, InputLineRows } from "@cairn/contract";

/** What the machine answered to Cancel, or why the outcome is unclear. */
export type CancelReply = Readonly<{ cancel: CancelOutcome; inputLine?: InputLineRows }> | Readonly<{ failed: string }>;

/** A message to put back in the box: the page's own copy, never what the terminal shows. */
export type CanceledSend = Readonly<{ sendId: string; text: string; images?: readonly string[] }>;

/** Set by the message box, which the text goes back into; null where the page cannot cancel. */
export const CancelWaitingContext = createContext<MutableRefObject<((sends: readonly CanceledSend[]) => void) | undefined> | null>(null);

export const CANCEL_NOTICES: Readonly<Record<Exclude<CancelOutcome, "canceled">, string>> = {
  "already-received": "Already received",
  refused: "Other messages are waiting too",
  partly: "Taken back into the input line",
  unknown: "Cancel unconfirmed",
};

/** A `data:` picture of the page's own, as the file the box takes. */
export function fileOfPicture(url: string, index: number): File {
  const type = url.slice(5, url.indexOf(";"));
  const bytes = Uint8Array.from(atob(url.slice(url.indexOf(",") + 1)), (character) => character.charCodeAt(0));
  return new File([bytes], `canceled-${String(index + 1)}.${type === "image/jpeg" ? "jpg" : "png"}`, { type });
}
