import { useLayoutEffect, useRef } from "react";

interface AgentActionConfirmationProps {
  readonly title: string;
  readonly label: string;
  readonly confirmText: string;
  readonly onCancel?: (() => void) | undefined;
  readonly onConfirm?: (() => void) | undefined;
  readonly children?: React.ReactNode;
  readonly modal?: boolean;
}

const panelStyle = "gap-3 border border-border-strong bg-surface p-4";

export function AgentActionConfirmation({
  title, label, confirmText, onCancel, onConfirm, children, modal = false,
}: AgentActionConfirmationProps): React.JSX.Element {
  const dialogRef = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (dialog === null) return;
    dialog.showModal();
    return () => dialog.close();
  }, [modal]);

  const content = (
    <>
      <h2 className="m-0 text-step-1 font-semibold text-ink">{title}</h2>
      {children}
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" onClick={onCancel} autoFocus>Cancel</button>
        <button className="bg-caution text-surface" type="button" onClick={onConfirm} disabled={onConfirm === undefined}>
          {confirmText}
        </button>
      </div>
    </>
  );

  if (modal) {
    return (
      <dialog
        ref={dialogRef}
        className={`${panelStyle} m-auto max-h-[calc(100%-2rem)] w-[calc(100%-2rem)] max-w-lg overflow-y-auto open:grid backdrop:bg-black/50`}
        aria-label={label}
        role="alertdialog"
        onCancel={(event) => { event.preventDefault(); onCancel?.(); }}
        onKeyDown={(event) => {
          if (event.key !== "Tab") return;
          // Keep Tab in the dialog when it would move to the browser chrome.
          const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
          const first = buttons[0];
          const last = buttons.at(-1);
          if (event.target === (event.shiftKey ? first : last)) {
            event.preventDefault();
            (event.shiftKey ? last : first)?.focus();
          }
        }}
      >
        {content}
      </dialog>
    );
  }

  return (
    <section
      className={`grid ${panelStyle}`}
      aria-label={label}
      role="alertdialog"
      onKeyDown={(event) => { if (event.key === "Escape") onCancel?.(); }}
    >
      {content}
    </section>
  );
}
