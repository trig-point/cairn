import "./RoleMark.css";
import { ROLE_MARKS, type MarkedRole } from "../fleet/roleMarks.ts";

/** The symbol alone, for a place that writes the word beside it. */
export function RoleSymbol({ role }: Readonly<{ role: MarkedRole }>): React.JSX.Element {
  const { Icon } = ROLE_MARKS[role];
  return <Icon className="role-symbol" fill="currentColor" strokeWidth={1.5} aria-hidden="true" />;
}

/** The symbol standing alone, its word in the hover and for screen readers. */
export function RoleMark({ role, hiddenClassName = "sr-only" }: Readonly<{ role: MarkedRole; hiddenClassName?: string }>): React.JSX.Element {
  const { word } = ROLE_MARKS[role];
  return (
    <span className="role-mark" title={word}>
      <RoleSymbol role={role} />
      <span className={hiddenClassName}>{word}</span>
    </span>
  );
}
