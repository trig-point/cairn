import { useLayoutEffect, useRef } from "react";

import { CONFIRM_AFTER_MS } from "../bypass.ts";

/** Answers a question only by a press of its own, not by the rest of the double-click or double tap that opened it. */
export function ConfirmButton({ onConfirm, ...button }: Omit<React.ComponentProps<"button">, "onClick" | "type"> & { readonly onConfirm: () => void }): React.JSX.Element {
  const shownAt = useRef(Infinity);
  useLayoutEffect(() => { shownAt.current = performance.now(); }, []);
  // The click count still catches a double-click that the system allows to be slower.
  return <button {...button} type="button" onClick={(event) => { if (event.detail <= 1 && event.timeStamp - shownAt.current >= CONFIRM_AFTER_MS) onConfirm(); }} />;
}
