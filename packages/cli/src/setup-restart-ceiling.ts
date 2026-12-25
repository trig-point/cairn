import { HERDR_RESTORE_CEILING_MILLISECONDS, UPGRADE_LOCK_CEILING_MILLISECONDS } from "./member-herdr-restore.ts";
import { SETUP_STEP_CEILING_MS } from "./setup-runner.ts";

/** For a step whose install may restart Herdr: the lock, Herdr's restore, then the agents coming back. */
export const SETUP_RESTART_STEP_CEILING_MS = SETUP_STEP_CEILING_MS + UPGRADE_LOCK_CEILING_MILLISECONDS + HERDR_RESTORE_CEILING_MILLISECONDS + HERDR_RESTORE_CEILING_MILLISECONDS;
