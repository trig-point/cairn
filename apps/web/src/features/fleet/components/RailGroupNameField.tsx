import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { useOptionalFleetSource } from "../../../shared/fleet/source.ts";
import { RAIL_GROUP_NAME_MAX_LENGTH } from "../railGroups.ts";

export interface RailGroupNameFieldProps {
  readonly initialName: string;
  /** Called with the trimmed name; an empty name cancels instead. */
  readonly onSubmit: (name: string) => void;
  readonly onCancel: () => void;
}

/** A group's name as a text field: Enter saves, Escape or leaving the field cancels. */
export function RailGroupNameField({ initialName, onSubmit, onCancel }: RailGroupNameFieldProps): React.JSX.Element {
  const [draft, setDraft] = useState(initialName);
  const [notConnected, setNotConnected] = useState(false);
  const input = useRef<HTMLInputElement | null>(null);
  const source = useOptionalFleetSource();
  const subscribe = useCallback((listener: () => void) => source?.subscribe((snapshot) => {
    if (snapshot.transport.state === "live") setNotConnected(false);
    listener();
  }) ?? (() => undefined), [source]);
  const isConnected = useCallback(() => source === null || source.snapshot().transport.state === "live", [source]);
  const connected = useSyncExternalStore(subscribe, isConnected, isConnected);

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
          if (!isConnected()) {
            setNotConnected(true);
            return;
          }
          const name = draft.trim();
          if (name.length === 0 || name === initialName) {
            onCancel();
            return;
          }
          onSubmit(name);
        }}
      />
      {notConnected && !connected ? <span className="ml-2 shrink-0 text-step--1 text-caution" role="alert">Not connected</span> : null}
    </div>
  );
}
