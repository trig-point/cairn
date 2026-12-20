import { statusWord, type StatusTone, type StatusWordRow } from "../../../shared/fleet/statusWord.ts";

const toneClass: Record<StatusTone, string> = {
  ok: "text-ok",
  "ink-2": "text-ink-2",
  "ink-3": "text-ink-3",
  caution: "text-caution",
  "needs-human": "text-needs-human",
};

/** The fleet row's one status word, in its colour, for surfaces outside the rail and dashboard. */
export function StatusWordBadge({
  row,
  className,
}: {
  row: StatusWordRow;
  className: string;
}): React.JSX.Element {
  const status = statusWord(row);
  return (
    <span className={`${className} ${toneClass[status.tone]}`} data-agent-status={status.word} title={status.title}>
      {status.word}
    </span>
  );
}
