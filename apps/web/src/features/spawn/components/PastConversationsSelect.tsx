import { useEffect } from "react";
import type { MachineFeed } from "../../../shared/fleet/model.js";
import { useDirectoryTransport, usePastConversations } from "../directory.ts";
import {
  isSessionListKind,
  machineListsSessions,
  pastConversationsView,
  type PastConversationsState,
  type SessionListKind,
} from "../pastConversations.ts";

type ResumeChoice = Readonly<{
  /** The chosen session id; empty means New conversation. */
  value: string;
  /** Session id to the name of the agent already running it. */
  openSessions: ReadonlyMap<string, string>;
  onChange: (sessionId: string | null) => void;
}>;

/** New conversation, or a past one to resume; one already open in a pane cannot be chosen. */
export function PastConversationsList({
  state,
  now,
  value,
  openSessions,
  onChange,
}: ResumeChoice & {
  readonly state: PastConversationsState | undefined;
  readonly now: Date;
}): React.JSX.Element {
  const view = pastConversationsView(state, now, openSessions);
  return (
    <label className="grid grid-cols-[minmax(0,1fr)] gap-2 text-step--1 text-ink-2" htmlFor="spawn-resume">
      resume
      <select
        data-walk="spawn-resume"
        id="spawn-resume"
        className="border border-border-strong bg-bg px-3 py-2 text-ink outline-accent"
        value={value}
        onChange={(changeEvent) => onChange(changeEvent.currentTarget.value || null)}
      >
        <option value="">New conversation</option>
        {view.options.map((option) => (
          <option key={option.sessionId} value={option.sessionId} disabled={option.openIn !== undefined}>
            {option.label}
          </option>
        ))}
      </select>
      {view.notes.map((note) => (
        <span key={note} className="text-step--1 text-ink-3">{note}</span>
      ))}
    </label>
  );
}

function ListedPastConversations({
  machine,
  kind,
  workingDirectory,
  ...choice
}: ResumeChoice & {
  readonly machine: string;
  readonly kind: SessionListKind;
  readonly workingDirectory: string;
}): React.JSX.Element {
  const { listSessions } = useDirectoryTransport();
  const state = usePastConversations(machine, kind, workingDirectory);
  useEffect(() => {
    listSessions?.(machine, kind, workingDirectory);
  }, [listSessions, machine, kind, workingDirectory]);
  return <PastConversationsList state={state} now={new Date()} {...choice} />;
}

/** Shown once a machine that lists sessions, a Claude Code, Codex or Gemini type, and a folder are chosen. */
export function PastConversationsSelect({
  machine,
  kind,
  workingDirectory,
  machineFeed,
  ...choice
}: ResumeChoice & {
  readonly machine: string;
  readonly kind: string;
  readonly workingDirectory: string;
  readonly machineFeed: MachineFeed | undefined;
}): React.JSX.Element | null {
  const directory = workingDirectory.trim();
  if (machine.length === 0 || directory.length === 0 || !isSessionListKind(kind) || !machineListsSessions(machineFeed)) {
    return null;
  }
  return <ListedPastConversations machine={machine} kind={kind} workingDirectory={directory} {...choice} />;
}
