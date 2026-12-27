import { useState } from "react";

import "./TrackedWork.css";

/** Remove, then a one-clause confirm naming the project. */
export function RemoveProject({ name, onRemove }: { readonly name: string; readonly onRemove: () => Promise<boolean> }): React.JSX.Element {
  const [step, setStep] = useState<"idle" | "confirm" | "removing">("idle");
  const [failed, setFailed] = useState(false);
  if (step === "idle") {
    return (
      <div className="tracked-work-rail__remove">
        <button type="button" aria-label={`Remove ${name}`} onClick={() => { setFailed(false); setStep("confirm"); }}>Remove</button>
        {failed ? <span role="status">Could not remove</span> : null}
      </div>
    );
  }
  return (
    <div role="group" aria-label={`Remove ${name}`} className="tracked-work-rail__remove">
      <span>Remove {name} from tracked work?</span>
      <button
        type="button"
        disabled={step === "removing"}
        onClick={() => {
          setStep("removing");
          void onRemove().then((removed) => { setFailed(!removed); setStep("idle"); });
        }}
      >
        Remove
      </button>
      <button type="button" disabled={step === "removing"} onClick={() => setStep("idle")}>Cancel</button>
    </div>
  );
}
