import { useRef } from "react";

import { Dialog, DialogContent, DialogTitle } from "../ui/dialog.tsx";

interface AgentActionConfirmationProps {
  readonly title: string;
  readonly label: string;
  readonly confirmText: string;
  readonly onCancel?: (() => void) | undefined;
  readonly onConfirm?: (() => void) | undefined;
  readonly children?: React.ReactNode;
  readonly modal?: boolean;
  /** Modal only: takes the focus on close when the opener cannot. */
  readonly fallbackFocus?: (() => HTMLElement | null | undefined) | undefined;
}

const panelStyle = "gap-3 border border-border-strong bg-surface p-4";
const titleStyle = "m-0 text-step-1 font-semibold text-ink";

export function AgentActionConfirmation({
  title, label, confirmText, onCancel, onConfirm, children, modal = false, fallbackFocus,
}: AgentActionConfirmationProps): React.JSX.Element {
  const opener = useRef<HTMLElement | null>(null);
  const actions = (
    <div className="flex flex-wrap justify-end gap-2">
      <button type="button" onClick={onCancel} autoFocus={!modal}>Cancel</button>
      <button className="bg-caution text-surface" type="button" onClick={onConfirm} disabled={onConfirm === undefined}>
        {confirmText}
      </button>
    </div>
  );

  if (modal) {
    return (
      <Dialog open onOpenChange={(open) => { if (!open) onCancel?.(); }}>
        <DialogContent
          aria-describedby={undefined}
          aria-labelledby={undefined}
          aria-label={label}
          aria-modal="true"
          role="alertdialog"
          showCloseButton={false}
          className={`${panelStyle} max-h-[calc(100%-2rem)] overflow-y-auto rounded-none shadow-none`}
          onInteractOutside={(event) => event.preventDefault()}
          onOpenAutoFocus={() => {
            opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            const back = opener.current;
            back?.focus();
            if (back === null || back === document.body || document.activeElement !== back) fallbackFocus?.()?.focus();
          }}
        >
          <DialogTitle className={titleStyle}>{title}</DialogTitle>
          {children}
          {actions}
        </DialogContent>
      </Dialog>
    );
  }

  return (
    <section
      className={`grid ${panelStyle}`}
      aria-label={label}
      role="alertdialog"
      onKeyDown={(event) => { if (event.key === "Escape") onCancel?.(); }}
    >
      <h2 className={titleStyle}>{title}</h2>
      {children}
      {actions}
    </section>
  );
}
