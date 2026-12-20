import { createElement } from "react";
import { createRoot } from "react-dom/client";

import { ComposerDraftsFixture } from "../src/features/agent/components/composerDraftsFixture.tsx";

/** Mounts the drafts fixture on the dev server, whose development React replays mount effects. */
export function mountComposerDraftsFixture(container: HTMLElement): void {
  createRoot(container).render(createElement(ComposerDraftsFixture));
}
