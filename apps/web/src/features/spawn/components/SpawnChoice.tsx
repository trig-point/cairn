const CHOICES = [["agent", "Agent"], ["terminal", "Terminal"]] as const;

export function SpawnChoice({ value, onChange }: Readonly<{
  value: "agent" | "terminal";
  onChange: (value: "agent" | "terminal") => void;
}>): React.JSX.Element {
  return (
    <div className="flex justify-center gap-2 px-5 pt-4" role="group" aria-label="What to start">
      {CHOICES.map(([choice, label]) => (
        <button key={choice} type="button" aria-pressed={value === choice}
          className={value === choice ? "button-primary" : "button-quiet"} onClick={() => onChange(choice)}>
          {label}
        </button>
      ))}
    </div>
  );
}
