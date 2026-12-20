interface AgentActionConfirmationProps {
  readonly title: string;
  readonly label: string;
  readonly confirmText: string;
  readonly onCancel?: (() => void) | undefined;
  readonly onConfirm?: (() => void) | undefined;
  readonly children?: React.ReactNode;
}

export function AgentActionConfirmation({
  title, label, confirmText, onCancel, onConfirm, children,
}: AgentActionConfirmationProps): React.JSX.Element {
  return (
    <section
      className="grid gap-3 border border-border-strong bg-surface p-4"
      aria-label={label}
      role="alertdialog"
      onKeyDown={(event) => { if (event.key === "Escape") onCancel?.(); }}
    >
      <h2 className="m-0 text-step-1 font-semibold text-ink">{title}</h2>
      {children}
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" onClick={onCancel} autoFocus>Cancel</button>
        <button className="bg-caution text-surface" type="button" onClick={onConfirm} disabled={onConfirm === undefined}>
          {confirmText}
        </button>
      </div>
    </section>
  );
}
