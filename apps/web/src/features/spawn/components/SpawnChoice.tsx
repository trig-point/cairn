const CHOICES = [["agent", "Agent"], ["terminal", "Terminal"]] as const;

export type SpawnKind = "agent" | "terminal";

/** Both forms stay mounted, so switching loses neither a chosen resume nor an open attempt's ID. */
export function SpawnChoice({ value, onChange, agent, terminal }: Readonly<{
  value: SpawnKind;
  onChange: (value: SpawnKind) => void;
  agent: React.ReactNode;
  terminal: React.ReactNode;
}>): React.JSX.Element {
  return (
    <>
      <div className="flex justify-center gap-2 px-5 pt-4" role="group" aria-label="What to start">
        {CHOICES.map(([choice, label]) => (
          <button key={choice} type="button" aria-pressed={value === choice}
            className={value === choice ? "button-primary" : "button-quiet"} onClick={() => onChange(choice)}>
            {label}
          </button>
        ))}
      </div>
      <div hidden={value !== "agent"}>{agent}</div>
      <div hidden={value !== "terminal"}>{terminal}</div>
    </>
  );
}
