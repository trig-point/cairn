import type { AgentSessionsListedMessage } from "@cairn/contract";

type ResumedSession = AgentSessionsListedMessage["entries"][number];

/** What a Claude start runs on: the saved key of a listed conversation, and otherwise a choice. */
export function PaidKeyField({ paidKeys, unread, chosen, resuming, saved, disabled, onChange }: Readonly<{
  paidKeys: readonly string[];
  /** Why the keys could not be listed; null where they were, or none are set up. */
  unread: string | null;
  chosen: string | undefined;
  resuming: boolean;
  /** The resumed conversation's row in the machine's list; undefined while the list does not hold it. */
  saved: ResumedSession | undefined;
  disabled: boolean;
  onChange: (name: string | null) => void;
}>): React.JSX.Element {
  const locked = resuming && saved !== undefined;
  const value = (locked ? saved.paidKey : chosen) ?? "";
  const unreadableRecord = locked && saved.paidRecord !== undefined;
  // A chosen key stays listed while the list is read again, or the field would show Subscriptions.
  const names = value === "" || paidKeys.includes(value) ? paidKeys : [...paidKeys, value];
  return (
    <label className="grid grid-cols-[minmax(0,1fr)] gap-2 text-step--1 text-ink-2" htmlFor="spawn-paid-key">
      account
      <select
        data-walk="spawn-paid-key"
        id="spawn-paid-key"
        className="border border-border-strong bg-bg px-3 py-2 text-ink outline-accent"
        value={value}
        disabled={disabled || locked}
        onChange={(changeEvent) => onChange(changeEvent.currentTarget.value || null)}
      >
        {!unreadableRecord ? (
          <>
            <option value="">Subscriptions</option>
            {names.map((name) => <option key={name} value={name}>Paid key: {name}</option>)}
          </>
        ) : <option value="">Paid record unreadable</option>}
      </select>
      {unread === null ? null : <span role="status">Paid keys unavailable: {unread}</span>}
    </label>
  );
}
