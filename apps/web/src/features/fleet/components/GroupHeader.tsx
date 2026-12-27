import { FLEET_RAIL_TOUCH_EXEMPT_REASON, TOUCH_EXEMPT_ATTRIBUTE } from "../../../shared/touchTargets.ts";
// The menu's sheet first: the fleet rail's rules override it.
import "./RailRowMenu.css";
import "./FleetRail.css";

export interface GroupHeaderProps {
  /** The head's own row. */
  readonly children: React.ReactNode;
  /** Null for a head with nothing to fold. `label` names the group to assistive technology. */
  readonly toggle: Readonly<{ expanded: boolean; controls: string; label: string; onToggle: () => void }> | null;
}

/** A group box's head: its row, and the button beside it that folds the lanes. */
export function GroupHeader({ children, toggle }: GroupHeaderProps): React.JSX.Element {
  return (
    <div className="fleet-rail__group-header">
      {children}
      {toggle === null ? null : (
        <button
          aria-controls={toggle.controls}
          aria-expanded={toggle.expanded}
          aria-label={`${toggle.expanded ? "collapse" : "expand"} ${toggle.label}`}
          {...{ [TOUCH_EXEMPT_ATTRIBUTE]: FLEET_RAIL_TOUCH_EXEMPT_REASON }}
          className="fleet-rail__group-toggle"
          type="button"
          onClick={toggle.onToggle}
        >
          <span aria-hidden="true" className="fleet-rail__group-disclosure">
            {toggle.expanded ? "⌄" : "›"}
          </span>
        </button>
      )}
    </div>
  );
}
