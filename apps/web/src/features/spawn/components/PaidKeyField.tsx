/** The account that the next press sends: a paid key by its name, or the subscriptions. */
export function PaidKeyField({ paidKeys, switchedOn = [], unread, value = "", locked, recordUnreadable, disabled, onChange }: Readonly<{
  paidKeys: readonly string[];
  switchedOn?: readonly string[] | undefined;
  /** Why the keys could not be listed; null where they were, or none are set up. */
  unread: string | null;
  value: string | undefined;
  /** The key is the conversation's own, or a start already holds it. */
  locked: boolean;
  recordUnreadable: boolean;
  disabled: boolean;
  onChange: (name: string | null) => void;
}>): React.JSX.Element {
  // A sent key stays listed while the list is read again, or the field would show Subscriptions.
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
        {!recordUnreadable ? (
          <>
            <option value="">{["Subscriptions", ...switchedOn.length === 0 ? [] : [switchedOn.join(", ")]].join(" or ")}</option>
            {names.map((name) => <option key={name} value={name}>Paid key: {name}</option>)}
          </>
        ) : <option value="">Paid record unreadable</option>}
      </select>
      {unread === null ? null : <span role="status">Paid keys unavailable: {unread}</span>}
    </label>
  );
}
