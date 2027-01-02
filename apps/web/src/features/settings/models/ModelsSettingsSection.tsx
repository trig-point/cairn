import { useState } from "react";
import type { MachineFeed } from "../../../shared/fleet/model.ts";
import { LaneModelSettingsSection } from "./LaneModelSettingsSection.tsx";
import { ReviewModelSettingsSection } from "./ReviewModelSettingsSection.tsx";

type ModelsView = "lanes" | "reviews";

/** Lane and review model settings behind one switcher; both stay mounted so save state is kept. */
export function ModelsSettingsSection({ accessToken, feeds }: Readonly<{
  accessToken?: string | undefined; feeds: readonly MachineFeed[];
}>): React.JSX.Element {
  const [view, setView] = useState<ModelsView>("lanes");
  const option = (value: ModelsView, label: string): React.JSX.Element => (
    <button key={value} type="button" role="tab" id={`models-tab-${value}`} aria-selected={view === value} aria-controls={`models-panel-${value}`}
      className={`min-h-11 pointer-coarse:min-h-[44px] cursor-pointer border px-4 text-step-0 ${view === value ? "border-accent bg-bg font-semibold text-ink" : "border-transparent bg-transparent text-ink-2"}`}
      onClick={() => setView(value)}>{label}</button>
  );
  return (
    <div id="models" className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <div role="tablist" aria-label="Model settings" className="flex flex-wrap gap-1 justify-self-start border border-border-strong bg-bg-sunk p-1">
        {option("lanes", "Lane models")}
        {option("reviews", "Review models")}
      </div>
      <div role="tabpanel" id="models-panel-lanes" aria-labelledby="models-tab-lanes" hidden={view !== "lanes"}>
        <LaneModelSettingsSection accessToken={accessToken} feeds={feeds} />
      </div>
      <div role="tabpanel" id="models-panel-reviews" aria-labelledby="models-tab-reviews" hidden={view !== "reviews"}>
        <ReviewModelSettingsSection accessToken={accessToken} feeds={feeds} />
      </div>
    </div>
  );
}
