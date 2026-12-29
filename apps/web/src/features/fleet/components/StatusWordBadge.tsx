import type { StatusTone } from "../../../shared/fleet/statusWord.ts";
import { unsaidText, type AgentWord } from "../railCardWords.ts";

const toneClass: Record<StatusTone, string> = {
  ok: "text-ok",
  "ink-2": "text-ink-2",
  "ink-3": "text-ink-3",
  caution: "text-caution",
  "needs-human": "text-needs-human",
};

/** The fleet row's one status word, in its colour, for surfaces outside the rail and dashboard. */
export function StatusWordBadge({
  status,
  className,
  runAgeShown = false,
}: {
  status: AgentWord;
  runAgeShown?: boolean;
  className: string;
}): React.JSX.Element {
  const unsaid = unsaidText(status, runAgeShown);
  return (
    <span className={`${className} ${toneClass[status.tone]}`} data-agent-status={status.word} title={status.title}>
      {status.word}
      {unsaid === null ? null : <span className="sr-only">{`: ${unsaid}`}</span>}
    </span>
  );
}
