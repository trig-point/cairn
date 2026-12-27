import { MoveScreen } from "../../features/move/index.tsx";
import { useOptionalAuth } from "../auth.ts";

export function MovePage(): React.JSX.Element {
  // The host takes a yes only from an Access sign-in, which only the public address has.
  if (useOptionalAuth()?.accessSession !== true) {
    return <main className="page-shell"><p role="status">Open this page at its public address</p></main>;
  }
  return <MoveScreen />;
}
