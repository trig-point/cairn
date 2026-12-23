import { Activity } from "react";

const CHOICES = [["agent", "Agent"], ["terminal", "Terminal"]] as const;

export type SpawnKind = "agent" | "terminal";

/** A hidden form keeps what was chosen in it and runs no effect, so it takes no keys and asks for nothing. */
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
      <Activity mode={value === "agent" ? "visible" : "hidden"}>{agent}</Activity>
      <Activity mode={value === "terminal" ? "visible" : "hidden"}>{terminal}</Activity>
    </>
  );
}
