import { Button } from "../ui/button.tsx";

type DiagramStatusProps = { readonly failure?: { readonly reason: string; readonly onRetry: () => void } };

/** The line shown in place of the canvas while it loads or lays out, or after layout fails. */
export function DiagramStatus({ failure }: DiagramStatusProps) {
  return (
    <div role="status" className="flex h-full items-center justify-center gap-3 text-step-0 text-ink-2">
      {failure === undefined ? "Laying out" : (
        <>
          <span title={failure.reason}>Layout failed</span>
          <Button size="sm" variant="outline" onClick={failure.onRetry}>Try again</Button>
        </>
      )}
    </div>
  );
}
