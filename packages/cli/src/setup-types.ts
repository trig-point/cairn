import { ConfigPublicationError } from "@cairn/contract/config-writer";
import { ConfigResolutionError } from "@cairn/contract/config";
import { CorpusHomePolicyError } from "@cairn/contract/corpus-home-policy";
import { SetupToolConflict } from "./setup-tool-spec.ts";
import type { SetupAgent } from "./setup-agent-types.ts";
import { OutsideCommandFailure, outsideCommandLogReason } from "./outside-command.ts";
import { HERDR_CONSENT_CODE, type InstallReasonCode } from "./install-shared-types.ts";
import { codedReason, setupConsentReason } from "./herdr-consent-text.ts";

export type SetupCheck = Readonly<{ state: "done-and-ours" | "absent" }>
  | Readonly<{ state: "conflicting" | "unknown"; reason: string; url?: string; detailLines?: readonly string[] }>;

export class SetupCancelled extends Error {
  constructor() { super("Setup cancelled."); this.name = "SetupCancelled"; }
}

/** A public setup failure whose message tells the user what to do. */
export class SetupStepFailed extends Error {}

/** An install refusal with a reason code; the message leads with the code, keeps the install's reason and names setup's own consent option. */
export class SetupInstallRefused extends SetupStepFailed {
  public readonly reasonCode: InstallReasonCode;
  public constructor(reasonCode: InstallReasonCode, reason: string, command?: string) {
    super(codedReason(reasonCode, reasonCode.code === HERDR_CONSENT_CODE ? setupConsentReason(reason, command) : reason));
    this.name = "SetupInstallRefused";
    this.reasonCode = reasonCode;
  }
}

/** The setup failure for an install outcome that was not written, keeping its reason code. */
export function setupInstallFailure(outcome: Readonly<{ reason: string; reasonCode?: InstallReasonCode }>, command?: string): SetupStepFailed {
  return outcome.reasonCode === undefined ? new SetupStepFailed(outcome.reason) : new SetupInstallRefused(outcome.reasonCode, outcome.reason, command);
}

export function setupCommandName(platform: NodeJS.Platform, bootstrap?: boolean, direct = "cairn setup"): string {
  return bootstrap ? (platform === "win32" ? "install.ps1" : "install.sh") : direct;
}
export class HostLauncherUpdateFailed extends SetupStepFailed {}
export class McpRegistrationFailed extends SetupStepFailed {
  public readonly agents: readonly SetupAgent[];
  public constructor(reason: string, agents: McpRegistrationFailed["agents"]) { super(reason); this.agents = agents; }
}

// These types already carry public diagnostics; arbitrary exceptions may contain credentials.
export function publicSetupFailureReason(error: unknown, fallback: string): string {
  return outsideCommandLogReason((error instanceof ConfigPublicationError || error instanceof OutsideCommandFailure || error instanceof SetupStepFailed || error instanceof ConfigResolutionError || error instanceof CorpusHomePolicyError || error instanceof SetupToolConflict)
    && error.message.trim() !== "" ? error.message : fallback);
}
