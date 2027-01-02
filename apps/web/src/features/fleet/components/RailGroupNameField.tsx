import { useContext, useEffect, useRef, useState } from "react";

import { RAIL_GROUP_NAME_MAX_LENGTH } from "../railGroups.ts";
import { railGroupsWritable } from "../state/railGroupsStore.ts";
import { RailGroupsContext } from "../state/useRailGroups.ts";
import { useConnectionMessage } from "./useConnectionMessage.ts";

export interface RailGroupNameFieldProps {
  readonly initialName: string;
  readonly held?: boolean;
  /** Called with the trimmed name; an empty name cancels instead. */
  readonly onSubmit: (name: string) => void;
  readonly onCancel: () => void;
}

/** A group's name as a text field: Enter saves, Escape or leaving the field cancels. */
export function RailGroupNameField({ initialName, held = false, onSubmit, onCancel }: RailGroupNameFieldProps): React.JSX.Element {
  const [draft, setDraft] = useState(initialName);
  const input = useRef<HTMLInputElement | null>(null);
  const store = useContext(RailGroupsContext);
  const { notice, allow } = useConnectionMessage<string>(held, () => {
    if (store === undefined) return !held;
    return railGroupsWritable(store.getSnapshot());
  });

  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);

  return (
    <div className="fleet-rail__row fleet-rail__group-name-row">
      <input
        ref={input}
        aria-label="Group name"
        className="fleet-rail__group-name-input"
        value={draft}
        maxLength={RAIL_GROUP_NAME_MAX_LENGTH}
        placeholder="Group name"
        spellCheck={false}
        autoComplete="off"
        onChange={(event) => setDraft(event.target.value)}
        onBlur={onCancel}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === "Escape") {
            event.preventDefault();
            onCancel();
            return;
          }
          if (event.key !== "Enter") {
            return;
          }
          event.preventDefault();
          if (!allow("group")) return;
          const name = draft.trim();
          if (name.length === 0 || name === initialName) {
            onCancel();
            return;
          }
          onSubmit(name);
        }}
      />
      {notice === null ? null : <span className="ml-2 shrink-0 text-step--1 text-caution" role="alert">{notice.text}</span>}
    </div>
  );
}
