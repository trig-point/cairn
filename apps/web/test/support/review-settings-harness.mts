import { createElement } from "react";
import { createRoot } from "react-dom/client";
import "../../src/styles.css";
import { LaneModelSettingsSection } from "../../src/features/settings/models/LaneModelSettingsSection.tsx";
import { ReviewModelSettingsSection } from "../../src/features/settings/models/ReviewModelSettingsSection.tsx";
import type { MachineFeed } from "../../src/shared/fleet/model.ts";

/** Both Models sections as the Settings page slots them, fed by scripted host routes. */
export function mountReviewSettings(container: HTMLElement, feeds: MachineFeed[]): void {
  createRoot(container).render(createElement("div", null,
    createElement(LaneModelSettingsSection, { feeds }),
    createElement(ReviewModelSettingsSection, { feeds })));
}
