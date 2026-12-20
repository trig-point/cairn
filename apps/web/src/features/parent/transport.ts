import { createContext } from "react";

import type { ParentChoice, ParentStateStore, ParentTarget } from "./state.ts";

export interface ParentTransport {
  readonly store: ParentStateStore;
  readonly sendParent: (target: ParentTarget, epoch: number, parent: ParentChoice) => boolean;
}
export const ParentContext = createContext<ParentTransport | null>(null);
