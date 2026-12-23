import { HERDR_RESTORE_CEILING_MILLISECONDS } from "./member-herdr-restore.ts";
import { SETUP_STEP_CEILING_MS } from "./setup-runner.ts";

/** For a step whose install may restart Herdr and then wait for its restore. */
export const SETUP_RESTART_STEP_CEILING_MS = SETUP_STEP_CEILING_MS + HERDR_RESTORE_CEILING_MILLISECONDS;
