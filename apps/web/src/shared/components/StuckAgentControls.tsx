import { useState } from "react";
import { AgentActionConfirmation } from "./AgentActionConfirmation.tsx";

export interface StuckAgentControlsProps {
  readonly kill: { readonly canKill: boolean; readonly busy: boolean; readonly notice: string | null };
  readonly onKill: () => void;
  readonly forget: { readonly canForget: boolean; readonly busy: boolean; readonly notice: string | null };
  readonly onForget: () => void;
}

export function StuckAgentControls({
  kill, onKill, forget, onForget, buttonClass,
}: StuckAgentControlsProps & { readonly buttonClass?: string }): React.JSX.Element {
  const [action, setAction] = useState<"Kill" | "Forget" | null>(null);
  if (action !== null) {
    const confirm = action === "Kill" ? onKill : onForget;
    return (
      <AgentActionConfirmation
        title={`${action} agent?`}
        label={`${action} confirmation`}
        confirmText={action}
        onCancel={() => setAction(null)}
        onConfirm={!(action === "Kill" ? kill.canKill : forget.canForget) ? undefined : () => {
          setAction(null);
          confirm();
        }}
      />
    );
  }
  return (
    <>
      <button type="button" className={buttonClass} onClick={() => setAction("Kill")} disabled={!kill.canKill}>
        {kill.busy ? "Killing..." : "Kill"}
      </button>
      <button type="button" className={buttonClass} onClick={() => setAction("Forget")} disabled={!forget.canForget}>
        {forget.busy ? "Forgetting..." : "Forget"}
      </button>
    </>
  );
}
