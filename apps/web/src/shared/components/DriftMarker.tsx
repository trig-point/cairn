/** The mark for a machine whose harness versions are not all current; the tooltip names each field. */
export function DriftMarker({ summary }: { readonly summary: string }): React.JSX.Element {
  return (
    <span
      className="ml-1 shrink-0 border border-caution px-1 text-step--1 leading-none text-caution"
      data-drift-marker=""
      title={summary}
    >
      Software out of date
    </span>
  );
}
