import { HERDR_RESTORE_CEILING_MILLISECONDS, UPGRADE_LOCK_CEILING_MILLISECONDS } from "./member-herdr-restore.ts";
import { GATEWAY_KEY_WAIT_MILLISECONDS } from "./model-gateway-dashboard.ts";
import { GATEWAY_IMAGE_DOWNLOAD_MILLISECONDS } from "./outside-command-limits.ts";
import type { SetupAnswers } from "./setup-answer-schema.ts";
import { SETUP_STEP_CEILING_MS, type SetupContext } from "./setup-runner.ts";

/** For a step whose install may restart Herdr: the lock, Herdr's restore, then the agents coming back. */
const SETUP_RESTART_STEP_CEILING_MS = SETUP_STEP_CEILING_MS + UPGRADE_LOCK_CEILING_MILLISECONDS + HERDR_RESTORE_CEILING_MILLISECONDS + HERDR_RESTORE_CEILING_MILLISECONDS;

/** The gateway step reads the gateways before and after the install, and can start a last key check at the end of the wait. */
const GATEWAY_READINGS_MILLISECONDS = 60_000;

export const hasLocalGateway = ({ answers }: Pick<SetupContext<SetupAnswers>, "answers">): boolean => answers.destination.modelGatewayMachine === answers.nodeId;

export function installCeiling(context: SetupContext<SetupAnswers>, restartsHerdr: boolean): number {
  return (restartsHerdr ? SETUP_RESTART_STEP_CEILING_MS : SETUP_STEP_CEILING_MS) + (hasLocalGateway(context) ? GATEWAY_IMAGE_DOWNLOAD_MILLISECONDS : 0);
}

export function gatewayCeiling(context: SetupContext<SetupAnswers>, restartsHerdr: boolean): number {
  return installCeiling(context, restartsHerdr) + GATEWAY_KEY_WAIT_MILLISECONDS + GATEWAY_READINGS_MILLISECONDS;
}
