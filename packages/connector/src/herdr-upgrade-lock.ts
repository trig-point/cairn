import { join } from "node:path";

import { tryTakeRunLock, type RunLock } from "@cairn/host-service";

/** One holder at a time: the sweep while its starts run, or an install from before it stops Herdr until the new connector answers. */
export function herdrUpgradeLockPath(stateRoot: string): string {
  return join(stateRoot, "herdr-upgrade-lock.db");
}

/** Undefined while someone else holds it; throws where it cannot be read, so that starts nothing either. */
export async function takeHerdrUpgradeLock(stateRoot: string): Promise<RunLock | undefined> {
  const attempt = await tryTakeRunLock(herdrUpgradeLockPath(stateRoot));
  if (attempt.kind === "held") return attempt.lock;
  if (attempt.kind === "busy") return undefined;
  throw new Error(`upgrade lock unread: ${attempt.message}`);
}
