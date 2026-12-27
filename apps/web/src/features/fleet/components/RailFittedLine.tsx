import type { LinePart } from "../railCardWords.ts";
import { useFittedLine } from "./useFittedLine.ts";

/** A card's second line with lanes: the counts, shortened to fit. */
export function RailLaneLine({ parts }: Readonly<{ parts: readonly LinePart[] }>): React.JSX.Element {
  const line = useFittedLine();
  // "3 lanes:" leads into its first count, so no dot stands between them.
  const full = parts.map((part) => part.title ?? part.text).join(" · ").replace(": · ", ": ");
  return (
    <span className="fleet-rail__lane-line" ref={line} title={full}>
      {parts.map((part) => (
        <span
          className={`fleet-rail__line-part${part.tone === undefined ? "" : ` status--${part.tone}`}`}
          data-drop={part.drop}
          data-part={part.key}
          key={part.key}
        >
          {part.text}
          {/* A title is a hover only: a screen reader gets it in the button's name. */}
          {part.title === undefined ? null : <span className="fleet-rail__hidden-text">{`: ${part.title}`}</span>}
        </span>
      ))}
    </span>
  );
}

/** A row's line that sheds its optional parts, the permission, before anything is cut off. */
export function RailFittedLine({ className, children, onLine }: Readonly<{
  className: string;
  children: React.ReactNode;
  onLine?: (line: HTMLSpanElement | null) => void;
}>): React.JSX.Element {
  const line = useFittedLine();
  return (
    <span
      className={className}
      ref={(element) => {
        line.current = element;
        onLine?.(element);
      }}
    >
      {children}
    </span>
  );
}
