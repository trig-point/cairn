export { AgentDeparted } from "./components/AgentDeparted.tsx";
export { AgentStuck } from "./components/AgentStuck.tsx";
export { InputLineNotice } from "./components/InputLineNotice.tsx";
export {
  AgentSurface,
  OwnCardContext,
} from "./components/AgentSurface.tsx";
export type {
  AgentSurfaceKillProps,
  AgentSurfaceProps,
} from "./components/AgentSurface.tsx";
export type { AgentQuestion, KillEvidence, KillState, StartingKillState } from "./surfaceState.ts";
export { startingKillState, withResumeSettling } from "./surfaceState.ts";
export { useStopControl, usesGuardedStop } from "./useStopControl.ts";
export { ComposerDraftReleaser, composerDraftsHoldUncarried, keepComposerDrafts } from "./composerDrafts.ts";
export type { StopControl } from "./useStopControl.ts";
