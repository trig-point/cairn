import { useState } from "react";

import type { TrackedWorkRegisterOutcome } from "../transport/index.ts";
import { registerText } from "./railText.ts";
import "./TrackedWork.css";

export interface TrackProjectFormProps {
  readonly onRegister: (project: string) => Promise<TrackedWorkRegisterOutcome>;
}

/** One Linear project or initiative URL (or a project slug), one button and one line for the outcome; the rail shows and selects the item. */
export function TrackProjectForm({ onRegister }: TrackProjectFormProps): React.JSX.Element {
  const [draft, setDraft] = useState("");
  const [adding, setAdding] = useState(false);
  const [line, setLine] = useState<string | null>(null);
  return (
    <form
      aria-label="Track a Linear project or initiative"
      className="tracked-work-rail__track"
      onSubmit={(event) => {
        event.preventDefault();
        setAdding(true);
        setLine("Adding");
        void onRegister(draft).then((outcome) => {
          setLine(registerText(outcome));
          setAdding(false);
        });
      }}
    >
      <input
        aria-label="Linear project or initiative URL"
        placeholder="Linear project or initiative URL"
        className="min-h-9 min-w-0 basis-full border border-border-strong bg-bg px-2 font-mono text-step--1 text-ink pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]"
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
      />
      <button className="tracked-work-rail__track-button" disabled={adding || draft.trim() === ""} type="submit">Track</button>
      {line === null ? null : <span className="tracked-work-rail__track-line" role="status">{line}</span>}
    </form>
  );
}
