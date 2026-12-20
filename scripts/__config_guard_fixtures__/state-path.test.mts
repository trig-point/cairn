/**
 * The fleet revocation state written as a literal instead of resolved through the config module.
 * The path names one operator's home, so a sidecar built this way keeps its revocation memory
 * wherever the author's machine happened to put it.
 */
export const illegalStatePath = "/Users/config-guard-fixture/.local/state/cairn/fleet-revocation.json";
