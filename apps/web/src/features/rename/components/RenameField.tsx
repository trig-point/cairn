import { useEffect, useRef, useState } from "react";

import { applyAgentNameInput, committedAgentName } from "../../../shared/agentNameInput.ts";
import { useAgentRename, type RenameSubject } from "../hooks/useRenameState.ts";
import { AGENT_NAME_RULE } from "../state.ts";
import "./RenameField.css";

export interface RenameFieldProps {
  readonly subject: RenameSubject;
  /** The name herdr holds now, or undefined for an unnamed agent. */
  readonly currentName: string | undefined;
  /** Called on Escape, an outside click, an unchanged Enter, or once the feed shows the new name. */
  readonly onClose: () => void;
  readonly className?: string;
  /** Unsaved text to reopen with, in place of the current name. */
  readonly initialDraft?: string | undefined;
  readonly onDraftChange?: ((draft: string) => void) | undefined;
  /** While the phase is not live, saving refuses instead of starting. */
  readonly held?: boolean | undefined;
}

/**
 * The agent's name as a text field: Enter saves, Escape or clicking elsewhere cancels, and a refusal
 * shows one short label. A saved name closes the field only once the feed reports it.
 */
export function RenameField({ subject, currentName, onClose, className, initialDraft, onDraftChange, held }: RenameFieldProps): React.JSX.Element {
  const rename = useAgentRename(subject, held === true);
  const [draft, setDraft] = useState(initialDraft ?? currentName ?? "");
  const field = useRef<HTMLSpanElement | null>(null);
  const input = useRef<HTMLInputElement | null>(null);
  const { record, reset, confirmFromFeed, busy } = rename;

  useEffect(() => {
    onDraftChange?.(draft);
  }, [draft, onDraftChange]);

  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);

  useEffect(() => {
    confirmFromFeed(currentName);
  }, [confirmFromFeed, currentName, record?.status]);

  useEffect(() => {
    if (record?.status === "renamed") {
      reset();
      onClose();
    }
  }, [onClose, record?.status, reset]);

  const unconfirmed = record?.status === "failed" && record.errorCode === "not-confirmed";
  useEffect(() => {
    if (unconfirmed) {
      setDraft(currentName ?? "");
    }
  }, [currentName, unconfirmed]);

  useEffect(() => {
    if (busy) {
      return undefined;
    }
    const cancelOnOutsidePress = (event: PointerEvent): void => {
      if (event.target instanceof Node && field.current?.contains(event.target) !== true) {
        reset();
        onClose();
      }
    };
    document.addEventListener("pointerdown", cancelOnOutsidePress, true);
    return () => document.removeEventListener("pointerdown", cancelOnOutsidePress, true);
  }, [busy, onClose, reset]);

  const close = (): void => {
    reset();
    onClose();
  };

  return (
    <span ref={field} className={["rename-field", className ?? ""].join(" ").trim()} data-rename-field="">
      <input
        ref={input}
        aria-label="Agent name"
        className="rename-field__input"
        value={draft}
        placeholder="name"
        spellCheck={false}
        autoCapitalize="off"
        autoComplete="off"
        disabled={busy}
        onChange={(event) => setDraft(applyAgentNameInput(event.currentTarget, event.nativeEvent))}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === "Escape") {
            event.preventDefault();
            close();
            return;
          }
          if (event.key !== "Enter") {
            return;
          }
          event.preventDefault();
          const name = committedAgentName(draft);
          if (name.length === 0) {
            return;
          }
          if (name === currentName) {
            close();
            return;
          }
          rename.submit(name);
        }}
      />
      {rename.notice === null ? null : (
        <span
          className="rename-field__notice"
          role="status"
          title={record?.outcome === "invalid-name" ? AGENT_NAME_RULE : undefined}
        >
          {rename.notice}
        </span>
      )}
    </span>
  );
}
