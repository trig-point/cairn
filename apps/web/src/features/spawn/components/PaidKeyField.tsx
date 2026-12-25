import type { AgentSessionsListedMessage } from "@cairn/contract";

type ResumedSession = AgentSessionsListedMessage["entries"][number];

/** What a Claude start runs on: a choice for a new conversation, and the saved one for a resume. */
export function PaidKeyField({ paidKeys, chosen, resuming, saved, disabled, onChange }: Readonly<{
  paidKeys: readonly string[];
  chosen: string | undefined;
  resuming: boolean;
  /** The resumed conversation's row in the machine's list; undefined while the list does not hold it. */
  saved: ResumedSession | undefined;
  disabled: boolean;
  onChange: (name: string | null) => void;
}>): React.JSX.Element {
  const value = (resuming ? saved?.paidKey : chosen) ?? "";
  const unknown = !resuming ? null : saved === undefined ? "Saved choice" : saved.paidRecord === undefined ? null : "Paid record unreadable";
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
        disabled={disabled || resuming}
        onChange={(changeEvent) => onChange(changeEvent.currentTarget.value || null)}
      >
        {unknown === null ? (
          <>
            <option value="">Subscriptions</option>
            {names.map((name) => <option key={name} value={name}>Paid key: {name}</option>)}
          </>
        ) : <option value="">{unknown}</option>}
      </select>
    </label>
  );
}
