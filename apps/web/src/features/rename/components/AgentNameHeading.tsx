import { createContext, useContext, useCallback, useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";

import type { RenameSubject } from "../hooks/useRenameState.ts";
import {
  closeHeadingRename,
  holdHeadingDraft,
  openHeadingDraft,
  openHeadingRename,
  updateHeadingDraft,
} from "../openHeadingDrafts.ts";
import { RenameField } from "./RenameField.tsx";
import { Button } from "../../../shared/ui/index.ts";

export const RenameCommandTarget = createContext<HTMLDivElement | null | undefined>(undefined);

export interface AgentNameHeadingProps {
  readonly subject: RenameSubject;
  /** What the page shows as the name, which for an unnamed agent includes its pane. */
  readonly displayName: string;
  readonly currentName: string | undefined;
  readonly canRename: boolean;
  /** While the phase is not live, saving a rename refuses instead of starting. */
  readonly held?: boolean | undefined;
}

/** The agent page's heading, with Rename beside it for touch and for discovery. */
export function AgentNameHeading({
  subject,
  displayName,
  currentName,
  canRename,
  held,
}: AgentNameHeadingProps): React.JSX.Element {
  const commandTarget = useContext(RenameCommandTarget);
  const [editing, setEditing] = useState(() => openHeadingDraft(subject) !== undefined);
  const stopEditing = useCallback(() => {
    closeHeadingRename(subject);
    setEditing(false);
  }, [subject]);
  const startEditing = useCallback(() => {
    openHeadingRename(subject, currentName ?? "");
    setEditing(true);
  }, [currentName, subject]);
  const onDraftChange = useCallback((text: string) => updateHeadingDraft(subject, text), [subject]);
  useLayoutEffect(() => (editing ? holdHeadingDraft(subject) : undefined), [editing, subject]);
  // An open field outlasts the capability blink a lease claim causes (see RailRowShell).
  if (editing) {
    return (
      <span className="text-step-2 font-semibold text-ink">
        <RenameField
          subject={subject}
          currentName={currentName}
          onClose={stopEditing}
          initialDraft={openHeadingDraft(subject)}
          onDraftChange={onDraftChange}
          held={held}
        />
      </span>
    );
  }
  const command = canRename ? (
    <Button
      type="button"
      className="min-h-11 min-w-11 border-border-strong bg-bg text-ink"
      variant="outline"
      data-rename-button=""
      data-touch-exempt={commandTarget === undefined ? undefined : "agent-header"}
      onClick={startEditing}
    >
      Rename
    </Button>
  ) : null;
  return (
    <span className={commandTarget === undefined ? "inline-flex items-baseline gap-2" : "min-w-0"}>
      <h1 className="m-0 text-step-2 font-semibold text-ink">{displayName}</h1>
      {commandTarget === undefined ? command : commandTarget && createPortal(command, commandTarget)}
    </span>
  );
}
