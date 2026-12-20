import { Pin } from "lucide-react";

/** The single mark for a machine with pinned settings, the same wherever a machine is named. */
export function PinnedMarker(): React.JSX.Element {
  return (
    <span
      aria-label="Pinned"
      className="inline-flex shrink-0 items-center text-accent"
      data-pinned-marker=""
      role="img"
      title="Pinned"
    >
      <Pin aria-hidden="true" size={12} strokeWidth={2.25} />
    </span>
  );
}
