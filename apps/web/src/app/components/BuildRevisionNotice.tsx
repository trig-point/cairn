import { PRODUCT_NAME } from "@cairn/contract/config-values";

export interface BuildRevisionNoticeProps {
  readonly onDismiss: () => void;
  readonly onReload: () => void;
}

export function BuildRevisionNotice({
  onDismiss,
  onReload,
}: BuildRevisionNoticeProps): React.JSX.Element {
  return (
    <div
      aria-live="polite"
      className="flex flex-wrap items-center gap-3 border-b border-caution bg-bg-sunk px-5 py-2 text-step--1 text-ink"
      role="status"
    >
      <p className="m-0 mr-auto">
        <strong>A newer build is deployed.</strong> Reload {PRODUCT_NAME} to get the latest version.
      </p>
      <button
        className="inline-flex min-h-8 pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] items-center justify-center border border-accent bg-accent px-3 py-1 font-semibold text-primary-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
        type="button"
        onClick={onReload}
      >
        Reload
      </button>
      <button
        className="text-ink-2 underline decoration-border-strong underline-offset-4 hover:text-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
        type="button"
        onClick={onDismiss}
      >
        Dismiss
      </button>
    </div>
  );
}
