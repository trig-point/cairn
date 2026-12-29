import { MoveScreen } from "../../features/move/index.tsx";
import { isPersonContext, personNeeded, useOptionalAuth } from "../auth.ts";

export function MovePage(): React.JSX.Element {
  const auth = useOptionalAuth();
  // The host takes a yes only from the person, never from the passphrase alone.
  if (!isPersonContext(auth)) {
    return <main className="page-shell"><p role="status">{personNeeded(auth)}</p></main>;
  }
  return <MoveScreen />;
}
