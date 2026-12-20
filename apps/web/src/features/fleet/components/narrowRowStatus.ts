import { createElement, Fragment, type JSX } from "react";

import type { AgentRow } from "../../../shared/fleet/model.js";
import { statusWord } from "../../../shared/fleet/statusWord.ts";

export interface NarrowMarker {
  readonly text: string;
  readonly className: string;
}

/** The narrow band's row status: one dot in the status word's colour, and at most one marker. */
export function renderNarrowRowStatus(
  row: AgentRow,
  marker: NarrowMarker | null,
): JSX.Element {
  const status = statusWord(row);
  const hasReadings = row.isParentStub !== true;
  // The narrow band has no title to carry an unknown reading's reason, so it is announced.
  const announced = row.assignment === "unknown" ? status.title : status.word;
  const readings = !hasReadings ? null : createElement(
    Fragment,
    null,
    createElement("span", {
      className: `fleet-rail__state-dot status--${status.tone}`,
      "aria-hidden": "true",
    }),
    createElement(
      "span",
      { className: "fleet-rail__hidden-text fleet-rail__hidden-text--status" },
      announced,
    ),
  );

  return createElement(
    "span",
    { className: "fleet-rail__row-status" },
    readings,
    marker === null ? null : createElement(
      Fragment,
      null,
      " ",
      // A tag repeating the hidden text is for sight only, so it is announced once.
      createElement("span", {
        className: marker.className,
        ...(hasReadings && marker.text === announced ? { "aria-hidden": "true" } : {}),
      }, marker.text),
    ),
  );
}
