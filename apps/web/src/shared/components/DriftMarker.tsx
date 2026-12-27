/** The mark for a drifted machine, in the rail badge's words; the tooltip names each field. */
export function DriftMarker({ headline, summary }: { readonly headline: string; readonly summary: string }): React.JSX.Element {
  return (
    <span
      className="ml-1 shrink-0 border border-caution px-1 text-step--1 leading-none text-caution"
      data-drift-marker=""
      title={summary}
    >
      {headline.charAt(0).toUpperCase() + headline.slice(1)}
    </span>
  );
}
