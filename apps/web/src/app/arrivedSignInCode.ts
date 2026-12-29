import { takeSignInCode } from "../features/transport/localSignIn.ts";

/** The code that `cairn open` put into the address. */
export const arrivedSignInCode = typeof window === "undefined" ? undefined
  : takeSignInCode(window.location, (path) => window.history.replaceState(window.history.state, "", path));
