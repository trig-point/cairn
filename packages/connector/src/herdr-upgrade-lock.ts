import { join } from "node:path";

import { tryTakeRunLock } from "@cairn/host-service";

/** Held by an install from before it stops Herdr until the new connector answers; the OS frees it if the install dies. */
export function herdrUpgradeLockPath(stateRoot: string): string {
  return join(stateRoot, "herdr-upgrade-lock.db");
}

/** Throws if the lock cannot be read, so no agent is started then either. */
export async function herdrUpgradeHeld(stateRoot: string): Promise<boolean> {
  const attempt = await tryTakeRunLock(herdrUpgradeLockPath(stateRoot));
  if (attempt.kind === "held") {
    attempt.lock.release();
    return false;
  }
  if (attempt.kind === "busy") return true;
  throw new Error(`upgrade lock unread: ${attempt.message}`);
}
