export type DuplicateWireState =
  | "waiting"
  | "blocked"
  | "question"
  | "running"
  | "starting";

export const duplicateWireState: DuplicateWireState = "waiting";
export const duplicateWireStates = [
  "waiting",
  "blocked",
  "question",
  "running",
  "starting",
] as const;

console.log(duplicateWireState, duplicateWireStates);
