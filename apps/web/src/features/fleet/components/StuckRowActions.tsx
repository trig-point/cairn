import { StuckAgentControls, type StuckAgentControlsProps } from "../../../shared/components/StuckAgentControls.tsx";

export type StuckRowActionsProps = StuckAgentControlsProps & { readonly occurrenceId: string | undefined };

export function StuckRowActions({ occurrenceId, kill, onKill, forget, onForget }: StuckRowActionsProps): React.JSX.Element {
  return (
    <div className="fleet-rail__stuck-actions" aria-label="Stuck agent actions">
      <StuckAgentControls
        key={occurrenceId}
        buttonClass="fleet-rail__stuck-action"
        kill={kill}
        onKill={onKill}
        forget={forget}
        onForget={onForget}
      />
      {kill.notice === null
        ? null
        : <span className="fleet-rail__stuck-notice" role="status">{kill.notice}</span>}
      {forget.notice === null
        ? null
        : <span className="fleet-rail__stuck-notice" role="status">{forget.notice}</span>}
    </div>
  );
}
